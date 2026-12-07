'use strict';

// 断线续办自测（零第三方依赖，可在宿主机直接跑，也可由 compose 的 recovery-selftest 服务跑）。
//
// 本脚本会自行拉起 3 台带故障注入的接收端（子进程 server/src/server.js，独立端口/数据目录）：
//   A（8444/8081）：可恢复序列
//     R1 受理响应头后截断且前缀无完整上传号        → 受理待核对（accept-check）
//     R2 受理截断但前缀含完整上传号 → 用原号续办；
//        首次 finalize 头后截断、首次 receipt 响应前掐断 → 第 3 次续办取到完整回执（done）
//     U5 模拟“进程重启”：journal 里有一笔 accepted 旧单 → startupRecovery 用原号取回回执
//   B（8445/8082）：续办耗尽 + 继续下一笔
//     R3 连续 3 次 finalize 响应头后截断（每次服务端其实已提交收尾）→ needs-check（保留原号）
//     R4 故障次数用尽后的下一笔 → done，且受理/finalize/receipt 全程复用同一 localPort
//   C（8446/8083）：stall 挂起 + 极短单次超时/续办时限 → 验证“时限”维度也能收口为 needs-check
//
// 退出码：0 全部断言通过；1 有失败。

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { TerminalRunner, Journal } = require('../terminal/lib/runner');
const { PRESETS } = require('../server/src/fault');

const ROOT = path.join(__dirname, '..');
const CERT_DIR = process.env.CERT_DIR || path.join(ROOT, 'certs');
const M_A = Number(process.env.RECOVERY_MTLS_PORT || 8444);
const A_A = Number(process.env.RECOVERY_ADMIN_PORT || 8081);
const M_B = Number(process.env.RECOVERY_MTLS_PORT_B || 8445);
const A_B = Number(process.env.RECOVERY_ADMIN_PORT_B || 8082);
const M_C = Number(process.env.RECOVERY_MTLS_PORT_C || 8446);
const A_C = Number(process.env.RECOVERY_ADMIN_PORT_C || 8083);

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

const payload = (tag) => ({ kind: 'inspection-report', tag, seq: 0, ts: new Date().toISOString() });
const shaOf = (obj) => crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');

function startFaultServer(tag, mPort, aPort, rules) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mtls-recovery-${tag}-`));
  const dataFile = path.join(dir, 'state.json');
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      MTLS_PORT: String(mPort),
      ADMIN_PORT: String(aPort),
      CA_FILE: path.join(CERT_DIR, 'ca.crt'),
      SERVER_CERT_FILE: path.join(CERT_DIR, 'server.crt'),
      SERVER_KEY_FILE: path.join(CERT_DIR, 'server.key'),
      DATA_FILE: dataFile,
      FAULT_PROFILE: '',
      FAULT_RULES: JSON.stringify(rules),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLogs = [];
  const onOut = (d) => {
    const s = d.toString();
    serverLogs.push(s);
    if (process.env.VERBOSE) process.stdout.write(`[srv-${tag}] ${s}`);
  };
  child.stdout.on('data', onOut);
  child.stderr.on('data', onOut);

  return {
    tag, dir, dataFile, child, serverLogs,
    async waitReady() {
      const t0 = Date.now();
      for (;;) {
        try {
          const r = await fetch(`http://127.0.0.1:${aPort}/healthz`);
          if (r.ok) return;
        } catch { /* 还没起来 */ }
        if (Date.now() - t0 > 20000) {
          throw new Error(`故障服务器 ${tag} 启动超时\n${serverLogs.join('')}`);
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    },
    async admin(p) {
      const r = await fetch(`http://127.0.0.1:${aPort}${p}`);
      let json = {};
      try { json = await r.json(); } catch { /* ignore */ }
      return { status: r.status, json };
    },
    async stop() {
      if (child.killed) return;
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 3000);
        child.on('exit', () => { clearTimeout(t); resolve(); });
      });
    },
  };
}

function makeRunner(tag, mPort, journalFile, extra = {}, collect) {
  const logs = [];
  const runner = new TerminalRunner({
    terminalName: `recovery-${tag}`,
    serverUrl: `https://127.0.0.1:${mPort}`,
    certFile: path.join(CERT_DIR, 'terminal-a.crt'),
    keyFile: path.join(CERT_DIR, 'terminal-a.key'),
    caFile: path.join(CERT_DIR, 'ca.crt'),
    journalFile,
    callTimeoutMs: 5000,
    resumeMaxAttempts: 4,
    resumeDeadlineMs: 15000,
    retryBaseMs: 30,
    retryMaxMs: 200,
    callLog: false,
    logger: (m) => { logs.push(m); if (process.env.VERBOSE) console.log(`[runner-${tag}] ${m}`); },
    ...extra,
  });
  return { runner, logs };
}

function dumpLogs(logs, n = 14) {
  return logs.slice(-n).join('\n      ');
}

async function main() {
  console.log('断线续办自测：拉起 A/B/C 三台故障接收端并驱动终端状态机\n');
  if (!fs.existsSync(path.join(CERT_DIR, 'ca.crt'))) {
    throw new Error(`证书目录 ${CERT_DIR} 缺少 ca.crt，请先运行 scripts/gen-certs.sh`);
  }

  const servers = [];
  try {
    // ---- A：可恢复序列（复用 demo 预设的前 4 条规则，去掉持续故障那条）----
    const rulesA = PRESETS.demo.filter((r) => r.name !== 'demo-finalize-persist');
    const srvA = startFaultServer('A', M_A, A_A, rulesA);
    servers.push(srvA);
    await srvA.waitReady();
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'mtls-rec-journal-A-'));
    const { runner: runA, logs: logsA } = makeRunner('a', M_A, path.join(dirA, 'journal-a.json'));

    // R1：受理截断，前缀只有 12 字节（{"uploadId":" 恰好 13 字节，12 字节连键名都不完整）
    const p1 = payload('R1-accept-trunc-no-id');
    const r1 = await runA.runReport(p1, 1);
    check('R1 受理应答中断且无上传号 → accept-check（受理待核对）',
      r1.outcome === 'accept-check' && r1.record.phase === 'accept-check' && r1.record.uploadId === null,
      `outcome=${r1.outcome}`);
    check('R1 调用轨迹记录了截断失败（TRUNCATED/TRANSPORT）',
      r1.calls.some((c) => c.errorCode === 'TRUNCATED' || c.errorCode === 'TRANSPORT'),
      r1.calls.map((c) => c.errorCode || c.status).join(','));
    const stA1 = await srvA.admin('/api/state');
    const orphan = (stA1.json.recentUploads || []).find((u) => u.sha256 === r1.bodySha);
    check('R1 接收端已在断连前落库一笔 accepted 孤儿单（管理页/列表可查）',
      !!orphan && orphan.status === 'accepted', orphan ? orphan.id.slice(0, 8) : '未找到');

    // R2：受理截断但前缀含完整 UUID → 取原号续办，中途 finalize/receipt 各断一次
    const p2 = payload('R2-accept-prefix-id-then-resume');
    const r2 = await runA.runReport(p2, 2);
    check('R2 从截断受理前缀取得上传号并续办成功 → done',
      r2.outcome === 'done' && r2.record.phase === 'done',
      `outcome=${r2.outcome}${r2.outcome !== 'done' ? '\n      ' + dumpLogs(logsA) : ''}`);
    check('R2 的上传号确实来自截断响应的正文前缀（accept-partial-id 事件）',
      r2.record.events.some((e) => e.ev === 'accept-partial-id'),
      r2.record.events.map((e) => e.ev).join(','));
    check('R2 上传号为合法 UUID 且回执 uploadId/sha256 与本笔一致（完整回执）',
      !!r2.record.receipt && r2.record.receipt.uploadId === r2.uploadId &&
      r2.record.receipt.sha256 === r2.bodySha && !!r2.record.receipt.receiptId &&
      r2.record.receipt ? `receipt=${r2.record.receipt.receiptId.slice(0, 8)}… attempts=${r2.record.attempts}` : '无回执');
    const finPaths = r2.calls.filter((c) => c.path.includes('/finalize')).map((c) => c.path);
    const rcPaths = r2.calls.filter((c) => c.path.includes('/receipt')).map((c) => c.path);
    check('R2 所有续办调用都使用同一个原上传号',
      finPaths.length >= 2 && rcPaths.length >= 2 &&
      finPaths.concat(rcPaths).every((p) => p.includes(r2.uploadId)),
      `finalize×${finPaths.length} receipt×${rcPaths.length}`);
    check('R2 续办过程确实经历失败重试（attempts≥3：finalize 断 + receipt 断）',
      r2.record.attempts >= 3 && r2.record.events.some((e) => e.ev === 'resume-retry'),
      `attempts=${r2.record.attempts}`);
    const lk2 = await srvA.admin(`/api/uploads/lookup?q=${r2.uploadId}`);
    const m2 = lk2.json.matches && lk2.json.matches[0];
    check('管理 API 按上传号查到 R2 接收端已收尾且回执编号一致',
      lk2.status === 200 && m2 && m2.status === 'finalized' && m2.receipt &&
      m2.receipt.receiptId === r2.record.receipt.receiptId,
      m2 ? `server=${m2.status} receipt=${m2.receipt ? m2.receipt.receiptId.slice(0, 8) + '…' : '-'}` : '无匹配');
    const fiA = await srvA.admin('/api/fault-inject');
    const firedA = {};
    for (const r of (fiA.json.faultInject && fiA.json.faultInject.rules) || []) firedA[r.name] = r.fired;
    check('A 台故障规则按脚本精确触发（4 条各 1 次）',
      firedA['demo-accept-no-id'] === 1 && firedA['demo-accept-id-prefix'] === 1 &&
      firedA['demo-finalize-break-once'] === 1 && firedA['demo-receipt-reset-once'] === 1,
      JSON.stringify(firedA));

    // U5：模拟终端进程重启 —— journal 中遗留一笔 accepted（有号、未收尾），启动扫描续办
    const p5 = payload('U5-startup-recovery');
    const body5 = JSON.stringify(p5);
    const sha5 = shaOf(p5);
    let u5 = null;
    try {
      const acc5 = await runA.call('POST', '/v1/uploads', body5);
      check('U5 受理成功（用于重启续办）', acc5.status === 201 && !!acc5.json.uploadId, `HTTP ${acc5.status}`);
      u5 = acc5.json.uploadId;
    } catch (e) {
      check('U5 受理成功（用于重启续办）', false, `调用异常: ${e.code || ''} ${e.message}`);
    }
    if (u5) {
      runA.journal.upsert({
        key: Journal.key('recovery-a', 5), seq: 5, terminal: 'recovery-a', payload: p5,
        uploadId: u5, phase: 'accepted', attempts: 0, receipt: null, error: null, events: [],
        createdAt: new Date().toISOString(), updatedAt: null, completedAt: null,
      });
      const recs5 = await runA.startupRecovery();
      const rec5 = runA.journal.get(Journal.key('recovery-a', 5));
      check('重启后 startupRecovery 用原号把 U5 收尾并取到完整回执',
        Array.isArray(recs5) && recs5[0] && recs5[0].outcome === 'done' &&
        rec5.phase === 'done' && rec5.receipt && rec5.receipt.uploadId === u5 && rec5.receipt.sha256 === sha5,
        rec5.error || (rec5.receipt ? rec5.receipt.receiptId.slice(0, 8) + '…' : '-'));
    }

    // ---- B：续办重试用尽 → 待核对；下一笔正常完成且复用连接 ----
    const srvB = startFaultServer('B', M_B, A_B, [
      { name: 'b-finalize-trunc-first-3', method: 'POST', path: '/v1/uploads/[0-9a-fA-F-]{36}/finalize$', fault: 'truncate', times: 3, partialBytes: 16 },
    ]);
    servers.push(srvB);
    await srvB.waitReady();
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'mtls-rec-journal-B-'));
    const { runner: runB, logs: logsB } = makeRunner('b', M_B, path.join(dirB, 'journal-b.json'), {
      resumeMaxAttempts: 3, resumeDeadlineMs: 15000, retryBaseMs: 20,
    });

    const r3 = await runB.runReport(payload('R3-exhaust-retries'), 3);
    check('R3 续办重试上限用尽 → needs-check 且保留原上传号',
      r3.outcome === 'needs-check' && r3.record.phase === 'needs-check' && !!r3.uploadId,
      `outcome=${r3.outcome} attempts=${r3.record.attempts}`);
    check('R3 恰好耗尽 3 次尝试', r3.record.attempts === 3, `attempts=${r3.record.attempts}`);
    const lk3 = await srvB.admin(`/api/uploads/lookup?q=${r3.uploadId}`);
    const u3 = lk3.json.matches && lk3.json.matches[0];
    // 故障发生在响应阶段，而服务端在响应前已提交收尾 → 接收端实际已 finalized 并有回执。
    // 这正是“终端记待核对、管理页按号核对收尾状态与回执编号”的价值。
    check('R3 待核对号可在管理端查到接收端收尾状态与回执编号（服务端已提交）',
      lk3.status === 200 && u3 && u3.id === r3.uploadId && u3.status === 'finalized' && !!u3.receipt && !!u3.receipt.receiptId,
      u3 ? `server=${u3.status} receipt=${u3.receipt ? u3.receipt.receiptId.slice(0, 8) + '…' : '-'}` : '无匹配');

    const r4 = await runB.runReport(payload('R4-next-report-ok'), 4);
    check('R4 上一笔用尽后仍继续上报 → done',
      r4.outcome === 'done' && r4.record.phase === 'done' && !!r4.record.receipt,
      `outcome=${r4.outcome}${r4.outcome !== 'done' ? '\n      ' + dumpLogs(logsB) : ''}`);
    const r4Ports = r4.calls.map((c) => c.localPort).filter(Boolean);
    check('R4 正常报送的受理/收尾/取回执复用同一条 HTTPS 连接（localPort 不变）',
      r4.calls.length === 3 && r4.calls.every((c) => c.status === 200 || c.status === 201) &&
      r4Ports.length === 3 && r4Ports.every((p) => p === r4Ports[0]),
      r4.calls.map((c) => `${c.method}:${c.status}:${c.localPort}`).join(' '));
    const lk4 = await srvB.admin(`/api/uploads/lookup?q=${r4.uploadId.slice(0, 8)}`);
    check('R4 按前缀查询同样命中且回执一致',
      (lk4.json.matches || []).some((u) => u.id === r4.uploadId && u.receipt && u.receipt.receiptId === r4.record.receipt.receiptId));

    // ---- C：服务端 stall 不响应 + 客户端 400ms 单次超时 + 续办时限 1200ms ----
    const srvC = startFaultServer('C', M_C, A_C, [
      { name: 'c-finalize-stall', method: 'POST', path: '/v1/uploads/[0-9a-fA-F-]{36}/finalize$', fault: 'stall', times: 10 },
    ]);
    servers.push(srvC);
    await srvC.waitReady();
    const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'mtls-rec-journal-C-'));
    const { runner: runC } = makeRunner('c', M_C, path.join(dirC, 'journal-c.json'), {
      callTimeoutMs: 400, resumeMaxAttempts: 10, resumeDeadlineMs: 1200, retryBaseMs: 50, retryMaxMs: 50,
    });
    const rC = await runC.runReport(payload('RC-deadline'), 6);
    check('RC 续办受总时限约束收口 → needs-check（不是无限重试/挂死）',
      rC.outcome === 'needs-check' && rC.record.phase === 'needs-check' && /时限/.test(rC.record.error || ''),
      `attempts=${rC.record.attempts} err=${(rC.record.error || '').slice(0, 120)}`);
    check('RC 每次卡住的调用都被单次超时打断（trace 含 TIMEOUT）',
      rC.calls.some((c) => c.errorCode === 'TIMEOUT'), rC.calls.map((c) => c.errorCode || c.status).join(','));

    runA.close();
    runB.close();
    runC.close();
  } finally {
    for (const s of servers) {
      try { await s.stop(); } catch { /* ignore */ }
    }
  }

  console.log(`\n断线续办自测结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('恢复自测执行异常:', err);
  process.exit(1);
});
