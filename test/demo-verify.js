'use strict';

// 本地断线演示核对器：读取终端 journal（每笔报告的续办状态），
// 再通过管理 API 按上传号查询接收端收尾状态与回执编号，打印对账表并断言预期。
//
// 用法：
//   node test/demo-verify.js
//   环境变量：JOURNAL_FILE（默认 ./data/demo-journal.json）
//             ADMIN_URL（默认 http://127.0.0.1:8080）
//   也可用命令行参数：node test/demo-verify.js <journalFile> <adminUrl>

const fs = require('fs');
const path = require('path');

const JOURNAL_FILE = process.argv[2] || process.env.JOURNAL_FILE || path.join(__dirname, '..', 'data', 'demo-journal.json');
const ADMIN_URL = process.argv[3] || process.env.ADMIN_URL || 'http://127.0.0.1:8080';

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

const short = (s, n = 8) => (s ? String(s).slice(0, n) + '…' : '-');
const PHASE_CN = {
  accepting: '受理中',
  accepted: '已拿号·待续办',
  resuming: '续办中',
  done: '已完成（完整回执）',
  'needs-check': '待核对（续办用尽）',
  'accept-check': '受理待核对（无上传号）',
  rejected: '被停用拒绝',
};

async function adminLookup(q) {
  const r = await fetch(`${ADMIN_URL}/api/uploads/lookup?q=${encodeURIComponent(q)}`);
  const j = await r.json().catch(() => ({}));
  return { status: r.status, matches: j.matches || [] };
}

async function main() {
  console.log('=== 断线续办演示：终端 journal × 接收端管理查询 对账 ===');
  console.log(`journal=${JOURNAL_FILE}`);
  console.log(`admin =${ADMIN_URL}\n`);

  if (!fs.existsSync(JOURNAL_FILE)) {
    console.error(`找不到终端日志 ${JOURNAL_FILE}，演示终端是否已跑完 4 笔？`);
    process.exit(1);
  }
  const records = JSON.parse(fs.readFileSync(JOURNAL_FILE, 'utf8'));
  const bySeq = new Map(records.map((r) => [r.seq, r]));

  console.log('--- 终端侧记录（terminal journal）---');
  for (const seq of [1, 2, 3, 4]) {
    const r = bySeq.get(seq);
    if (!r) {
      console.log(`  报告 #${seq}: 缺失`);
      continue;
    }
    console.log(
      `  #${seq} 终端状态=${PHASE_CN[r.phase] || r.phase} ` +
      `上传号=${r.uploadId ? short(r.uploadId, 13) : '（无）'} ` +
      `尝试=${r.attempts || 0} ` +
      `回执=${r.receipt ? short(r.receipt.receiptId, 13) : '-'}` +
      (r.error ? `\n         末错误: ${String(r.error).slice(0, 160)}` : '')
    );
  }
  console.log('');

  // 报告 1：受理待核对，无上传号
  const r1 = bySeq.get(1);
  check('报告1 记为“受理待核对”且没有上传号',
    r1 && r1.phase === 'accept-check' && !r1.uploadId, r1 ? r1.phase : '缺失');

  // 报告 2：续办成功，终端回执与接收端一致
  const r2 = bySeq.get(2);
  check('报告2 续办完成并持有完整回执',
    r2 && r2.phase === 'done' && r2.receipt && r2.receipt.uploadId === r2.uploadId,
    r2 ? `${r2.phase} attempts=${r2.attempts}` : '缺失');
  if (r2 && r2.uploadId) {
    const lk = await adminLookup(r2.uploadId);
    const srv = lk.matches[0];
    check('报告2 管理页按上传号查到接收端“已收尾”，回执编号与终端一致',
      lk.status === 200 && srv && srv.status === 'finalized' &&
      srv.receipt && srv.receipt.receiptId === r2.receipt.receiptId,
      srv ? `server=${srv.status} receipt=${short(srv.receipt && srv.receipt.receiptId, 13)}` : '无匹配');
  }

  // 报告 3：终端侧待核对（续办用尽），接收端按号可查（故障在响应阶段，服务端已提交收尾）
  const r3 = bySeq.get(3);
  check('报告3 原上传号被记为“待核对”（时限/重试用尽）',
    r3 && r3.phase === 'needs-check' && !!r3.uploadId && r3.attempts >= 3,
    r3 ? `${r3.phase} attempts=${r3.attempts}` : '缺失');
  if (r3 && r3.uploadId) {
    const lk = await adminLookup(r3.uploadId);
    const srv = lk.matches[0];
    check('报告3 的待核对上传号在管理页可查：接收端收尾状态 + 回执编号',
      lk.status === 200 && srv && srv.id === r3.uploadId &&
      (srv.status === 'finalized' ? !!srv.receipt.receiptId : srv.status === 'accepted'),
      srv ? `接收端状态=${srv.status} 回执编号=${srv.receipt ? srv.receipt.receiptId : '无'}` : '无匹配');
    console.log(`\n  👉 人工核对：在管理页 ${ADMIN_URL}/ 输入上传号 ${r3.uploadId}`);
    console.log(`     （终端判“待核对”，接收端实际状态如上；凭回执编号即可销账）`);
  }

  // 报告 4：耗尽后继续的下一笔正常完成
  const r4 = bySeq.get(4);
  check('报告4 在报告3 用尽后仍正常上报并完成',
    r4 && r4.phase === 'done' && r4.receipt, r4 ? r4.phase : '缺失');
  if (r4 && r4.uploadId) {
    const lk = await adminLookup(r4.uploadId.slice(0, 8)); // 用前缀查，顺带验证前缀查询
    const srv = (lk.matches || []).find((u) => u.id === r4.uploadId);
    check('报告4 前缀查询命中且回执一致',
      !!srv && srv.status === 'finalized' && srv.receipt.receiptId === r4.receipt.receiptId,
      srv ? short(srv.receipt.receiptId, 13) : '未命中');
  }

  // 故障注入统计
  try {
    const fr = await fetch(`${ADMIN_URL}/api/fault-inject`);
    const fj = await fr.json();
    if (fj.faultInject) {
      console.log('\n--- 故障注入触发统计 ---');
      for (const rule of fj.faultInject.rules) {
        console.log(`  ${rule.name.padEnd(28)} 匹配=${String(rule.matches).padStart(2)} 触发=${rule.fired}${rule.times != null ? '/' + rule.times : ''}`);
      }
    }
  } catch { /* 统计可选 */ }

  console.log(`\n演示核对结果: ${passed} 通过, ${failed} 失败`);
  if (failed === 0) {
    console.log('✅ 断线续办链路符合预期：无号→受理待核对；有号→原号续办到完整回执；用尽→待核对并继续下一笔。');
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('demo-verify 异常:', err);
  process.exit(1);
});
