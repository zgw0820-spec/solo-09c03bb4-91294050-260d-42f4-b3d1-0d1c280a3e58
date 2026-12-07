'use strict';

// 样例巡检终端（CLI）：持客户端证书，通过 keep-alive 复用同一条 HTTPS 连接，
// 周期性执行 上传(受理) → 续办收尾 → 取完整回执。
//
// 断线行为见 terminal/lib/runner.js：
//   - 正常报送：单连接复用（日志 localPort 不变）；
//   - 受理应答中断且无上传号：记“受理待核对”，跳过本笔继续下一笔；
//   - 已拿到上传号：重连后用原号 finalize + receipt，取到完整回执才记完成；
//   - 续办有时限(RESUME_DEADLINE_MS)与重试上限(RESUME_MAX_ATTEMPTS)，
//     用尽后原上传号记“待核对”（写入 JOURNAL_FILE），继续上报下一笔；
//   - 进程重启会先扫描 journal，把未完成记录用原号续办。
//
// 日志打印对端看到的本地端口 localPort：端口不变即说明连接被复用。

const { TerminalRunner } = require('./lib/runner');

const INTERVAL_MS = Number(process.env.INTERVAL_MS || 3000);
const MAX_REPORTS = Number(process.env.MAX_REPORTS || 0); // >0：处理 N 笔后退出（演示/自测用）

const runner = new TerminalRunner();
const log = (msg) => runner.log(msg);

let running = true;
let reportsThisRun = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildPayload(seq) {
  return {
    kind: 'inspection-report',
    terminal: runner.cfg.terminalName,
    seq,
    metrics: {
      checkpoint: 'CP-' + (1 + Math.floor(Math.random() * 8)),
      temperature: +(15 + Math.random() * 20).toFixed(1),
      humidity: +(30 + Math.random() * 60).toFixed(1),
      battery: +(60 + Math.random() * 40).toFixed(0),
    },
    ts: new Date().toISOString(),
  };
}

async function main() {
  log(
    `启动，目标 ${runner.cfg.serverUrl}，证书 ${runner.cfg.certFile}，每 ${INTERVAL_MS}ms 上报一次` +
      `（正常报送复用同一连接；续办上限 ${runner.cfg.resumeMaxAttempts} 次 / 时限 ${runner.cfg.resumeDeadlineMs}ms；` +
      `journal=${runner.cfg.journalFile}${MAX_REPORTS > 0 ? `；MAX_REPORTS=${MAX_REPORTS}` : ''}）`
  );

  // 重启/重连场景：先把 journal 里未完成的单子用原号收尾
  try {
    await runner.startupRecovery();
  } catch (err) {
    log(`启动续办扫描异常（不影响新上报）: ${err.message}`);
  }

  while (running) {
    if (MAX_REPORTS > 0 && reportsThisRun >= MAX_REPORTS) {
      log(`已处理 ${reportsThisRun} 笔（MAX_REPORTS=${MAX_REPORTS}），终端正常退出`);
      break;
    }
    const seq = runner.journal.maxSeq() + 1;
    const n = seq;
    try {
      await runner.runReport(buildPayload(n), n);
    } catch (err) {
      // 状态机内部已消化传输错误；这里兜底任何意外，保证循环不被一笔报告拖死
      log(`上传 #${n} 处理异常（已跳过本笔，继续后续）: ${err && err.stack ? err.message : err}`);
    }
    reportsThisRun += 1;

    if (MAX_REPORTS > 0 && reportsThisRun >= MAX_REPORTS) {
      log(`已处理 ${reportsThisRun} 笔（MAX_REPORTS=${MAX_REPORTS}），终端正常退出`);
      break;
    }
    // 可被 SIGTERM/SIGINT 提前结束的等待
    const waited = Math.min(INTERVAL_MS, 250);
    let elapsed = 0;
    while (running && elapsed < INTERVAL_MS) {
      await sleep(waited);
      elapsed += waited;
    }
  }
  runner.close();
  process.exit(0);
}

process.on('SIGTERM', () => {
  running = false;
  log('收到 SIGTERM，停止上报循环');
});
process.on('SIGINT', () => {
  running = false;
  log('收到 SIGINT，停止上报循环');
});

main().catch((err) => {
  console.error('终端致命错误:', err);
  process.exit(1);
});
