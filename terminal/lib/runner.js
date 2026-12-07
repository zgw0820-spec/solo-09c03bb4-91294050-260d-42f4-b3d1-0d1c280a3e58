'use strict';

// 样例终端的“断线续办”核心（与 CLI terminal.js 解耦，便于自测直接驱动）。
//
// 修复的问题：旧版 call() 只在响应流 'end' 时 settle。若响应头已到、正文收齐前
// 连接断开（Node 22 实测：res 依次触发 aborted / error(ECONNRESET) / close(complete=false)，
// 但 req 不触发 error），await call() 会永久挂起，而终端主循环是串行 await ——
// 后续所有巡检报告都发不出。
//
// 本模块的三层保障：
//   1) call() 对响应截断/中断/超时一律以 CallError 拒绝（带已收正文前缀），绝不挂死；
//      keep-alive agent 在坏连接销毁后于下一次调用自动新建连接，正常报送仍复用同一连接。
//   2) 每笔报告写 JSON 日志（journal，临时文件+改名），状态机：
//        accepting ──受理 201 且解析出上传号──▶ accepted ──续办──▶ done（凭 GET receipt 完整回执）
//                  └─受理应答中断且前缀中也无上传号──▶ accept-check（受理待核对，跳过本笔）
//        accepted/resuming ──续办在时限/重试上限内取到完整回执──▶ done
//                          └─用尽──▶ needs-check（原上传号记为待核对，主循环继续下一笔）
//   3) 续办严格使用原上传号：POST finalize（服务端幂等）→ GET receipt，
//      只有 receipt 接口返回 200 且回执 uploadId/receiptId/sha256/签名等完整一致，才记 done。
//      进程重启后 startupRecovery() 扫描 journal 中未完成记录，用原号继续办。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const UUID_SOURCE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const UUID_RE = new RegExp(`^${UUID_SOURCE}$`);
const UUID_EXTRACT_RE = new RegExp(`${UUID_SOURCE}`, 'i');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractUuid(text) {
  if (!text) return null;
  const m = String(text).match(UUID_EXTRACT_RE);
  return m ? m[0] : null;
}

class CallError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'CallError';
    this.code = code; // TIMEOUT | TRANSPORT | TRUNCATED | BAD_JSON
    Object.assign(this, extra);
  }
}

// ---- 终端侧持久化日志（一笔报告一条记录，原子改名写入）----
class Journal {
  constructor(file) {
    this.file = file;
    this.records = [];
    this.byKey = new Map();
    this._load();
  }

  static key(terminal, seq) {
    return `${terminal}#${seq}`;
  }

  _load() {
    try {
      const arr = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(arr)) {
        for (const r of arr) {
          if (r && r.key) {
            this.records.push(r);
            this.byKey.set(r.key, r);
          }
        }
      }
    } catch {
      // 首次运行或日志损坏：从空开始（不影响上报）
    }
  }

  get(key) {
    return this.byKey.get(key) || null;
  }

  all() {
    return this.records.slice().sort((a, b) => Number(a.seq) - Number(b.seq));
  }

  maxSeq() {
    return this.records.reduce((m, r) => Math.max(m, Number(r.seq) || 0), 0);
  }

  unfinished() {
    return this.records.filter((r) => r.phase === 'accepted' || r.phase === 'resuming');
  }

  upsert(rec) {
    rec.updatedAt = new Date().toISOString();
    if (!this.byKey.has(rec.key)) {
      this.records.push(rec);
      this.byKey.set(rec.key, rec);
    }
    this._save();
    return rec;
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.records, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

const defaultConfig = () => ({
  terminalName: process.env.TERMINAL_NAME || 'terminal-a',
  serverUrl: process.env.SERVER_URL || 'https://localhost:8443',
  certFile: process.env.CERT_FILE || `./certs/${process.env.TERMINAL_NAME || 'terminal-a'}.crt`,
  keyFile: process.env.KEY_FILE || `./certs/${process.env.TERMINAL_NAME || 'terminal-a'}.key`,
  caFile: process.env.CA_FILE || './certs/ca.crt',
  journalFile: process.env.JOURNAL_FILE || './data/terminal-journal.json',
  intervalMs: Number(process.env.INTERVAL_MS || 3000),
  callTimeoutMs: Number(process.env.CALL_TIMEOUT_MS || 10000), // 单次请求整体超时
  resumeMaxAttempts: Number(process.env.RESUME_MAX_ATTEMPTS || 5), // 续办重试上限（次）
  resumeDeadlineMs: Number(process.env.RESUME_DEADLINE_MS || 60000), // 单笔续办总时限
  retryBaseMs: Number(process.env.RETRY_BASE_MS || 500), // 退避基数
  retryMaxMs: Number(process.env.RETRY_MAX_MS || 4000), // 退避上限
  callLog: process.env.CALL_LOG === '1', // 打印每次 HTTP 调用的 localPort/复用情况
});

class TerminalRunner {
  constructor(opts = {}) {
    this.cfg = { ...defaultConfig(), ...opts };
    this.log = typeof opts.logger === 'function' ? opts.logger : (msg) => console.log(`[${new Date().toISOString()}] [${this.cfg.terminalName}] ${msg}`);
    this.journal = new Journal(this.cfg.journalFile);
    this._socketMark = new WeakSet();
    this.trace = []; // 最近一轮 runReport 的调用轨迹（自测用）
    this.agent = new https.Agent({
      keepAlive: true,
      maxSockets: 1, // 强制单连接，直观展示“正常报送复用同一连接”；坏连接销毁后自动新建
      keepAliveMsecs: 1000,
      cert: fs.readFileSync(this.cfg.certFile),
      key: fs.readFileSync(this.cfg.keyFile),
      ca: fs.readFileSync(this.cfg.caFile),
    });
  }

  // 健壮的单次 HTTPS 调用：任何“头到了正文没齐”的情况都 reject，绝不挂起。
  call(method, urlPath, bodyText) {
    const cfg = this.cfg;
    return new Promise((resolve, reject) => {
      const u = new URL(cfg.serverUrl);
      const headers = { 'content-type': 'application/json' };
      if (bodyText !== undefined) headers['content-length'] = Buffer.byteLength(bodyText);

      let settled = false;
      let traceRecorded = false;
      let sock = null;
      let localPort; // 在 socket 分配时快照：销毁后 Node 会清空 socket.localPort
      let reused = false;
      const startedAt = Date.now();
      const timer = setTimeout(() => {
        const e = new CallError('TIMEOUT', `单次请求超过 ${cfg.callTimeoutMs}ms 仍未完成`, {
          localPort,
        });
        try {
          req.destroy(e);
        } catch {
          /* ignore */
        }
      }, cfg.callTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(arg);
      };
      const recordTrace = (entry) => {
        if (traceRecorded) return;
        traceRecorded = true;
        this.trace.push(entry);
        if (cfg.callLog) {
          const target = urlPath.replace(UUID_EXTRACT_RE, ':uploadId');
          const tail = entry.status ? `HTTP ${entry.status}` : `失败 ${entry.errorCode || 'ERROR'}`;
          this.log(`  ↳ ${method} ${target} → ${tail} ` +
            `localPort=${entry.localPort} ${reused ? '复用连接' : '新建连接'} ${entry.ms}ms`);
        }
      };

      const req = https.request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: urlPath,
          method,
          agent: this.agent,
          headers,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          const failBody = (code, message) => {
            recordTrace({
              method, path: urlPath, status: res.statusCode,
              localPort, reused,
              ms: Date.now() - startedAt, errorCode: code,
            });
            done(reject, new CallError(code, message, {
              status: res.statusCode,
              headersReceived: true,
              partialText: Buffer.concat(chunks).toString('utf8'),
              localPort,
            }));
          };
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let json = {};
            try {
              json = raw ? JSON.parse(raw) : {};
            } catch {
              return failBody('BAD_JSON', `响应正文不是完整 JSON（HTTP ${res.statusCode}，收到 ${raw.length} 字节）`);
            }
            recordTrace({
              method, path: urlPath, status: res.statusCode,
              localPort, reused, ms: Date.now() - startedAt,
            });
            done(resolve, { status: res.statusCode, json, raw, localPort, reused });
          });
          // 关键：补齐响应流的中断监听，否则旧实现会在这里永久等待。
          res.on('aborted', () => {
            if (!res.complete) failBody('TRUNCATED', '响应在正文收齐前被中断（res aborted）');
          });
          res.on('error', (e) => failBody('TRANSPORT', `响应流错误: ${e.code || e.message}`));
          res.on('close', () => {
            if (!res.complete && !settled) failBody('TRUNCATED', '连接在响应正文收齐前关闭（res close, complete=false）');
          });
        }
      );

      req.on('socket', (s) => {
        sock = s;
        if (s) {
          // socket 分配时可能尚未 connect（首连），localPort 要等连接建立后才有；
          // 而连接销毁后 Node 又会清空 localPort，所以在 connect/secureConnect 时快照。
          const capturePort = () => {
            if (s.localPort) localPort = s.localPort;
          };
          capturePort();
          s.once('connect', capturePort);
          s.once('secureConnect', capturePort);
          reused = this._socketMark.has(s);
          this._socketMark.add(s);
        }
      });
      req.on('error', (e) => {
        const code = e instanceof CallError ? e.code : 'TRANSPORT';
        recordTrace({
          method, path: urlPath, status: undefined,
          localPort, reused,
          ms: Date.now() - startedAt, errorCode: code,
        });
        done(reject, e instanceof CallError ? e : new CallError('TRANSPORT', `请求失败: ${e.code || e.message}`, {
          localPort,
        }));
      });

      if (bodyText !== undefined) req.write(bodyText);
      req.end();
    });
  }

  _event(rec, ev, msg) {
    rec.events = rec.events || [];
    rec.events.push({ at: new Date().toISOString(), ev, msg });
    if (rec.events.length > 60) rec.events.splice(0, rec.events.length - 60);
  }

  // 完整回执校验：必须来自 receipt 查询接口，且关键字段与本笔一致、签名齐全。
  _validReceipt(receipt, uploadId, bodySha) {
    if (!receipt || typeof receipt !== 'object') return false;
    if (typeof receipt.receiptId !== 'string' || !UUID_RE.test(receipt.receiptId)) return false;
    if (receipt.uploadId !== uploadId) return false;
    if (typeof receipt.signature !== 'string' || receipt.signature.length < 32) return false;
    if (typeof receipt.issuedAt !== 'string') return false;
    if (bodySha && receipt.sha256 !== bodySha) return false;
    return true;
  }

  // 用原上传号续办：finalize（幂等）→ receipt（完整回执为准）。有总时限与尝试上限。
  async resume(rec, bodySha) {
    const cfg = this.cfg;
    const id = rec.uploadId;
    if (!id) {
      rec.phase = 'accept-check';
      rec.error = '无上传号，无法续办';
      this.journal.upsert(rec);
      return 'accept-check';
    }
    const deadline = Date.now() + cfg.resumeDeadlineMs;
    rec.phase = 'resuming';
    this.journal.upsert(rec);
    let lastError = rec.error || null;

    while (rec.attempts < cfg.resumeMaxAttempts && Date.now() < deadline) {
      rec.attempts += 1;
      const attempt = rec.attempts;
      this.journal.upsert(rec);
      try {
        // 1) 收尾。服务端幂等：重复调用返回同一笔的原回执。
        let f;
        try {
          f = await this.call('POST', `/v1/uploads/${id}/finalize`);
        } catch (e) {
          throw new Error(`finalize 调用中断[${e.code}] ${e.message}`);
        }
        if (f.status === 403 || f.status === 404) {
          rec.phase = 'needs-check';
          rec.error = `收尾被接收端拒绝 HTTP ${f.status}: ${f.json && f.json.error ? f.json.error : ''}`;
          this._event(rec, 'needs-check', rec.error);
          this.journal.upsert(rec);
          this.log(`上传 #${rec.seq} (${id.slice(0, 8)}…) 原号收尾被拒 HTTP ${f.status} → 记为待核对`);
          return 'needs-check';
        }
        if (f.status !== 200 || !f.json || f.json.status !== 'finalized') {
          throw new Error(`finalize 未成功: HTTP ${f.status}`);
        }

        // 2) 从回执查询接口取完整回执 —— 这是“记为完成”的唯一判据。
        let r;
        try {
          r = await this.call('GET', `/v1/uploads/${id}/receipt`);
        } catch (e) {
          throw new Error(`取回执调用中断[${e.code}] ${e.message}`);
        }
        if (r.status === 200 && this._validReceipt(r.json.receipt, id, bodySha)) {
          rec.receipt = r.json.receipt;
          rec.phase = 'done';
          rec.completedAt = new Date().toISOString();
          rec.error = null;
          this._event(rec, 'done', `第 ${attempt} 次续办从 receipt 接口取到完整回执 ${rec.receipt.receiptId}`);
          this.journal.upsert(rec);
          this.log(
            `上传 #${rec.seq} 完成: id=${id.slice(0, 8)}… 回执编号=${rec.receipt.receiptId.slice(0, 8)}… ` +
            `（续办第 ${attempt}/${cfg.resumeMaxAttempts} 次取到完整回执，取回执HTTP=200，` +
            `localPort=${r.localPort}${r.reused ? ' 复用连接' : ' 新建连接'}）`
          );
          return 'done';
        }
        if (r.status === 403 || r.status === 404) {
          rec.phase = 'needs-check';
          rec.error = `回执查询被接收端拒绝 HTTP ${r.status}: ${r.json && r.json.error ? r.json.error : ''}`;
          this._event(rec, 'needs-check', rec.error);
          this.journal.upsert(rec);
          this.log(`上传 #${rec.seq} (${id.slice(0, 8)}…) 回执查询 HTTP ${r.status} → 记为待核对`);
          return 'needs-check';
        }
        if (r.status === 409) throw new Error('回执尚未就绪(409)，重新收尾后再取');
        throw new Error(`回执响应异常: HTTP ${r.status}`);
      } catch (e) {
        lastError = e.message;
        this._event(rec, 'resume-retry', `第 ${attempt}/${cfg.resumeMaxAttempts} 次续办未完成: ${e.message}`);
        this.log(`上传 #${rec.seq} (${id.slice(0, 8)}…) 续办第 ${attempt}/${cfg.resumeMaxAttempts} 次未完成: ${e.message}`);
        if (rec.attempts >= cfg.resumeMaxAttempts || Date.now() >= deadline) break;
        const delay = Math.min(cfg.retryBaseMs * Math.pow(2, rec.attempts - 1), cfg.retryMaxMs);
        const wait = Math.max(0, Math.min(delay, deadline - Date.now()));
        if (wait > 0) await sleep(wait);
      }
    }

    // 时限或重试上限用尽：原上传号留档为“待核对”，交由管理页按号核对，主循环继续下一笔。
    const reason = `续办用尽（尝试 ${rec.attempts}/${cfg.resumeMaxAttempts} 次，时限 ${cfg.resumeDeadlineMs}ms）；最后错误: ${lastError}`;
    rec.phase = 'needs-check';
    rec.error = reason;
    this._event(rec, 'needs-check', reason);
    this.journal.upsert(rec);
    this.log(`上传 #${rec.seq} 原上传号 ${id} 续办时限/重试已用尽 → 记为【待核对】（${reason}），继续上报下一笔`);
    return 'needs-check';
  }

  // 处理一笔巡检报告：受理 → 有号则有界续办 → 返回结果。任何情况都不抛出到主循环。
  async runReport(payload, seq) {
    this.trace = [];
    const key = Journal.key(this.cfg.terminalName, seq);
    let rec = this.journal.get(key);
    if (!rec) {
      rec = {
        key,
        seq,
        terminal: this.cfg.terminalName,
        payload,
        uploadId: null,
        phase: 'accepting',
        attempts: 0,
        receipt: null,
        error: null,
        events: [],
        createdAt: new Date().toISOString(),
        updatedAt: null,
        completedAt: null,
      };
      this.journal.upsert(rec);
    } else {
      rec.payload = payload;
      this.journal.upsert(rec);
    }

    const bodyText = JSON.stringify(payload);
    const bodySha = crypto.createHash('sha256').update(bodyText).digest('hex');

    // 1) 受理（只做一次：失败且无号时按要求跳过，不重新受理以免产生新号/重复单）
    if (!rec.uploadId) {
      try {
        const up = await this.call('POST', '/v1/uploads', bodyText);
        if (up.status === 201 && up.json && typeof up.json.uploadId === 'string' && UUID_RE.test(up.json.uploadId)) {
          rec.uploadId = up.json.uploadId;
          rec.phase = 'accepted';
          this._event(rec, 'accept-ok', `受理成功，取得上传号 ${rec.uploadId}`);
          this.journal.upsert(rec);
          this.log(`上传 #${seq} 已受理: 上传号=${rec.uploadId}（HTTP 201，localPort=${up.localPort}${up.reused ? ' 复用连接' : ' 新建连接'}）`);
        } else if (up.status === 403) {
          rec.phase = 'rejected';
          rec.error = (up.json && up.json.error) || 'certificate revoked';
          this._event(rec, 'rejected', `受理被拒 HTTP 403: ${rec.error}`);
          this.journal.upsert(rec);
          this.log(`上传 #${seq} 被拒绝: HTTP 403 ${rec.error} (localPort=${up.localPort})`);
          return { outcome: 'rejected', record: rec, calls: this.trace.slice(), bodySha };
        } else {
          rec.phase = 'accept-check';
          rec.error = `受理返回非预期 HTTP ${up.status}`;
          this._event(rec, 'accept-check', rec.error);
          this.journal.upsert(rec);
          this.log(`上传 #${seq} 受理应答异常 HTTP ${up.status}，未取得上传号 → 记为【受理待核对】，跳过本笔并继续上报`);
          return { outcome: 'accept-check', record: rec, calls: this.trace.slice(), bodySha };
        }
      } catch (e) {
        // 应答中断：若已收正文前缀里恰好含完整上传号，视为“已拿到上传号”，用原号续办；
        // 否则按题目规则记“受理待核对”，跳过这笔。
        const extracted = extractUuid(e.partialText || '');
        if (extracted) {
          rec.uploadId = extracted;
          rec.phase = 'accepted';
          this._event(rec, 'accept-partial-id', `受理应答中断[${e.code}]，从已收正文前缀取得完整上传号 ${extracted}`);
          this.journal.upsert(rec);
          this.log(`上传 #${seq}: 受理应答中断（${e.code}）但已从响应前缀取得上传号 ${extracted.slice(0, 8)}… → 重连后用原号续办`);
        } else {
          rec.phase = 'accept-check';
          rec.error = `受理应答中断且未取得上传号[${e.code}] ${e.message}`;
          this._event(rec, 'accept-lost', rec.error);
          this.journal.upsert(rec);
          this.log(`上传 #${seq}: 受理应答中断（${e.code}）且没拿到上传号 → 记为【受理待核对】，跳过这笔并继续上报`);
          return { outcome: 'accept-check', record: rec, calls: this.trace.slice(), bodySha };
        }
      }
    }

    // 2) 已拿到上传号：有界续办，直到取到完整回执或用尽预算
    const outcome = await this.resume(rec, bodySha);
    return { outcome, record: rec, calls: this.trace.slice(), bodySha, uploadId: rec.uploadId };
  }

  // 进程重启后的续办扫描：journal 中 accepted/resuming 的记录一律用原号接着办。
  async startupRecovery() {
    const pending = this.journal.unfinished().sort((a, b) => Number(a.seq) - Number(b.seq));
    if (!pending.length) {
      this.log('启动续办扫描：journal 中没有未完成的上传');
      return [];
    }
    this.log(`启动续办扫描：发现 ${pending.length} 笔已受理但未确认回执的记录，用原上传号续办（时限/上限按当前配置）`);
    const results = [];
    for (const rec of pending) {
      rec.attempts = 0; // 新进程给一笔全新的续办预算
      const bodySha = rec.payload ? crypto.createHash('sha256').update(JSON.stringify(rec.payload)).digest('hex') : null;
      results.push({ seq: rec.seq, uploadId: rec.uploadId, outcome: await this.resume(rec, bodySha) });
    }
    return results;
  }

  close() {
    this.agent.destroy();
  }
}

module.exports = { TerminalRunner, Journal, CallError, extractUuid, UUID_RE };
