#!/usr/bin/env bash
# 本地断线演示（宿主机，零 Docker 也能跑）：
#   1. 生成/复用证书；
#   2. 起一台带 FAULT_PROFILE=demo 故障注入的接收端（8443 mTLS / 8080 管理页，端口可用环境变量改）；
#   3. 跑真实样例终端 terminal/terminal.js（MAX_REPORTS=4，短时限/少重试），
#      脚本化复现：受理截断无号→受理待核对；受理截断带号+收尾/回执中断→原号续办成功；
#      续办重试用尽→原上传号待核对；下一笔正常完成；
#   4. test/demo-verify.js 读终端 journal 并调管理 API 按上传号对账；
#   5. 默认保留接收端运行，方便打开管理页按号查看；Ctrl-C 清理退出。
#
# 环境变量：
#   DEMO_MTLS_PORT（默认 8443） DEMO_ADMIN_PORT（默认 8080）
#   DEMO_NONINTERACTIVE=1       核对完立即清理退出（供自测/CI）
set -euo pipefail
cd "$(dirname "$0")/.."

DEMO_MTLS_PORT="${DEMO_MTLS_PORT:-8443}"
DEMO_ADMIN_PORT="${DEMO_ADMIN_PORT:-8080}"
DEMO_DATA="${DEMO_DATA:-./data/demo-state.json}"
DEMO_JOURNAL="${DEMO_JOURNAL:-./data/demo-journal.json}"
DEMO_SERVER_LOG="${DEMO_SERVER_LOG:-./data/demo-server.log}"
DEMO_TERMINAL_LOG="${DEMO_TERMINAL_LOG:-./data/demo-terminal.log}"
DEMO_NONINTERACTIVE="${DEMO_NONINTERACTIVE:-0}"

./scripts/gen-certs.sh ./certs
mkdir -p data
rm -f "$DEMO_DATA" "$DEMO_DATA.tmp" "$DEMO_JOURNAL" "$DEMO_JOURNAL.tmp" "$DEMO_SERVER_LOG" "$DEMO_TERMINAL_LOG"

# 端口占用预检（避免和 npm start / 其它演示实例冲突）：
# admin 端口走 HTTP 健康检查；mTLS 端口只做 TCP 连通探测（无客户端证书时 TLS 必然失败）。
export DEMO_ADMIN_PORT DEMO_MTLS_PORT
node -e '
  const net = require("net");
  const ap = Number(process.env.DEMO_ADMIN_PORT), mp = Number(process.env.DEMO_MTLS_PORT);
  const tcpBusy = (port) => new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    let done = false;
    const finish = (busy) => { if (done) return; done = true; try { s.destroy(); } catch {} resolve(busy); };
    s.on("connect", () => finish(true));
    s.on("error", () => finish(false));
    setTimeout(() => finish(false), 800);
  });
  (async () => {
    let adminBusy = false;
    try { const r = await fetch(`http://127.0.0.1:${ap}/healthz`); adminBusy = r.ok; } catch {}
    const mtlsBusy = await tcpBusy(mp);
    if (adminBusy || mtlsBusy) {
      console.error(`[demo] 端口占用（admin=${ap} busy=${adminBusy}, mtls=${mp} busy=${mtlsBusy}）。` +
        `可能已有服务在跑，请用 DEMO_ADMIN_PORT / DEMO_MTLS_PORT 换端口。`);
      process.exit(2);
    }
    process.exit(0);
  })();
'

echo "[demo] 启动故障注入接收端: mTLS=:${DEMO_MTLS_PORT} admin=:${DEMO_ADMIN_PORT} profile=demo"
FAULT_PROFILE=demo \
MTLS_PORT="$DEMO_MTLS_PORT" ADMIN_PORT="$DEMO_ADMIN_PORT" \
CA_FILE=./certs/ca.crt \
SERVER_CERT_FILE=./certs/server.crt \
SERVER_KEY_FILE=./certs/server.key \
DATA_FILE="$DEMO_DATA" \
  node server/src/server.js >"$DEMO_SERVER_LOG" 2>&1 &
SRV_PID=$!
CLEANED=0

cleanup() {
  if [[ "$CLEANED" == "1" ]]; then return 0; fi
  CLEANED=1
  echo
  echo "[demo] 清理：停止故障接收端 (pid=$SRV_PID)"
  kill "$SRV_PID" 2>/dev/null || true
  wait "$SRV_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# 等管理端健康
node -e '
  const port = Number(process.env.DEMO_ADMIN_PORT);
  const t0 = Date.now();
  (function poll() {
    fetch(`http://127.0.0.1:${port}/healthz`).then((r) => { if (r.ok) process.exit(0); throw new Error("not ready"); })
      .catch(() => { if (Date.now() - t0 > 15000) { console.error("故障接收端启动超时，见 data/demo-server.log"); process.exit(1); } setTimeout(poll, 200); });
  })();
'

echo "[demo] 启动演示终端（使用 terminal-a 证书，4 笔报告后自动退出；逐次调用日志见下）"
echo "----------------------------------------------------------------------"
TERMINAL_NAME=demo-terminal \
SERVER_URL="https://127.0.0.1:${DEMO_MTLS_PORT}" \
CERT_FILE=./certs/terminal-a.crt \
KEY_FILE=./certs/terminal-a.key \
CA_FILE=./certs/ca.crt \
JOURNAL_FILE="$DEMO_JOURNAL" \
INTERVAL_MS=400 \
MAX_REPORTS=4 \
CALL_LOG=1 \
CALL_TIMEOUT_MS=5000 \
RESUME_MAX_ATTEMPTS=3 \
RESUME_DEADLINE_MS=20000 \
RETRY_BASE_MS=150 \
RETRY_MAX_MS=1000 \
  node terminal/terminal.js 2>&1 | tee "$DEMO_TERMINAL_LOG"
echo "----------------------------------------------------------------------"

echo "[demo] 终端已跑完 4 笔，开始按上传号对账 ..."
ADMIN_URL="http://127.0.0.1:${DEMO_ADMIN_PORT}" \
JOURNAL_FILE="$DEMO_JOURNAL" \
  node test/demo-verify.js

echo
echo "[demo] 产物：终端日志 $DEMO_TERMINAL_LOG；终端 journal $DEMO_JOURNAL；接收端状态 $DEMO_DATA；服务日志 $DEMO_SERVER_LOG"
echo "[demo] 打开管理页按上传号查看收尾状态与回执编号: http://localhost:${DEMO_ADMIN_PORT}/"

if [[ "$DEMO_NONINTERACTIVE" == "1" ]]; then
  echo "[demo] DEMO_NONINTERACTIVE=1，核对完成，退出并清理。"
  exit 0
fi

echo "[demo] 接收端保持运行以便人工查看；按 Ctrl-C 停止并清理。"
wait "$SRV_PID"
