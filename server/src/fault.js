'use strict';

// 断线故障注入（仅用于本地断线演示与自测；默认关闭）。
//
// 启用方式（二选一）：
//   FAULT_PROFILE=demo          使用内置脚本化预设（见 PRESETS）
//   FAULT_RULES='[ {..} ]'      自定义规则 JSON
//
// 每条规则在“某个请求的响应即将发出”时匹配，可精确复现题目中的故障点：
// 响应头已经发出、正文尚未收齐，连接即被断开。
//
// 规则字段：
//   name         规则名（统计/日志用）
//   method       可选：'GET' / 'POST'
//   path         可选：针对 URL pathname 的正则源码（如 '^/v1/uploads$'）
//   fault        'truncate'（发响应头+正文前缀后销毁）
//                | 'reset-heads'（只发响应头后销毁）
//                | 'reset'（不发任何响应头直接销毁连接）
//                | 'stall'（收到请求后一直不响应，靠客户端超时退出）
//   onCall       可选：仅第 N 次匹配该 method+path 的请求触发（1 起）
//   fromCall     可选：从第 N 次匹配起触发
//   times        可选：最多触发多少次（缺省不限）
//   partialBytes truncate 时写出的正文前缀字节数（默认 16）

const { sendJson } = require('./util');

// 内置演示预设：与 test/demo-disconnect.sh、docker-compose.demo.yml、
// test/demo-verify.js 中 MAX_REPORTS=4 / RESUME_MAX_ATTEMPTS=3 的脚本严格对齐。
//
// 调用计数（同一台故障接收端、同一个演示终端）：
//   报告1 受理 A1 → demo-accept-no-id（前缀 12 字节，无完整上传号）→ 受理待核对
//   报告2 受理 A2 → demo-accept-id-prefix（前缀 49 字节含完整 UUID）→ 取出原号续办
//          续办尝试1 finalize F1 → demo-finalize-break-once（头后截断）
//          续办尝试2 finalize F2 正常；receipt R1 → demo-receipt-reset-once（响应前掐断）
//          续办尝试3 finalize F3 幂等正常；receipt R2 正常 → 完成
//   报告3 受理 A3 正常；其 3 次续办的 finalize 分别是全局 F4/F5/F6
//          → demo-finalize-persist（fromCall=4, times=3）全部头后截断 → 重试用尽 → 待核对
//   报告4 受理 A4 正常；finalize F7 已超出 persist 的 times → 正常；receipt R3 正常 → 完成
const PRESETS = {
  demo: [
    {
      name: 'demo-accept-no-id',
      method: 'POST',
      path: '^/v1/uploads$',
      fault: 'truncate',
      onCall: 1,
      times: 1,
      partialBytes: 12,
    },
    {
      name: 'demo-accept-id-prefix',
      method: 'POST',
      path: '^/v1/uploads$',
      fault: 'truncate',
      onCall: 2,
      times: 1,
      partialBytes: 49, // {"uploadId":" 占 13 字节 + 36 字节 UUID = 49，前缀恰好含完整上传号
    },
    {
      name: 'demo-finalize-break-once',
      method: 'POST',
      path: '/v1/uploads/[0-9a-fA-F-]{36}/finalize$',
      fault: 'truncate',
      onCall: 1,
      times: 1,
      partialBytes: 12,
    },
    {
      name: 'demo-receipt-reset-once',
      method: 'GET',
      path: '/v1/uploads/[0-9a-fA-F-]{36}/receipt$',
      fault: 'reset',
      onCall: 1,
      times: 1,
    },
    {
      name: 'demo-finalize-persist',
      method: 'POST',
      path: '/v1/uploads/[0-9a-fA-F-]{36}/finalize$',
      fault: 'truncate',
      fromCall: 4,
      times: 3,
      partialBytes: 16,
    },
  ],
};

class FaultInjector {
  constructor(rules) {
    this.rules = (rules || []).map((r) => ({
      ...r,
      pathRe: r.path ? new RegExp(r.path) : null,
      matches: 0, // 匹配 method+path 的请求总数
      fired: 0, // 实际触发故障的次数
    }));
  }

  // 返回本次请求应触发的规则（并更新计数）；无则 null。
  // 注意：每条规则都独立统计“匹配其 method+path 的请求序号”，且计数对所有命中规则
  // 先统一累加（即使另一条规则本次被选中触发），这样 onCall/fromCall 的序号在
  // 多条规则共用同一端点时仍然与真实请求次序对齐。
  match(req) {
    let pathname = '/';
    try {
      pathname = new URL(req.url, 'https://localhost').pathname;
    } catch {
      /* 保持 '/' */
    }
    let chosen = null;
    for (const r of this.rules) {
      if (r.method && r.method !== req.method) continue;
      if (r.pathRe && !r.pathRe.test(pathname)) continue;
      r.matches += 1;
      const callHit =
        r.onCall !== undefined ? r.matches === r.onCall : r.fromCall !== undefined ? r.matches >= r.fromCall : true;
      const cap = r.times === undefined ? Infinity : r.times;
      if (!chosen && callHit && r.fired < cap) chosen = r;
    }
    if (chosen) chosen.fired += 1;
    return chosen;
  }

  stats() {
    return {
      enabled: true,
      rules: this.rules.map((r) => ({
        name: r.name || '(unnamed)',
        method: r.method || 'ANY',
        path: r.path || 'ANY',
        fault: r.fault,
        matches: r.matches,
        fired: r.fired,
        times: r.times === undefined ? null : r.times,
      })),
    };
  }
}

function createFaultInjector() {
  if (process.env.FAULT_RULES) {
    try {
      const rules = JSON.parse(process.env.FAULT_RULES);
      if (Array.isArray(rules) && rules.length) {
        console.log(`[fault] 已启用自定义故障规则 ${rules.length} 条（FAULT_RULES）`);
        return new FaultInjector(rules);
      }
      console.log('[fault] FAULT_RULES 为空或非数组，故障注入关闭');
    } catch (err) {
      console.error('[fault] FAULT_RULES JSON 解析失败，故障注入关闭:', err.message);
    }
    return null;
  }
  const profile = process.env.FAULT_PROFILE;
  if (profile) {
    const rules = PRESETS[profile];
    if (!rules) {
      console.error(`[fault] 未知 FAULT_PROFILE=${profile}，可用: ${Object.keys(PRESETS).join(', ')}`);
      return null;
    }
    console.log(`[fault] 已启用故障预设 FAULT_PROFILE=${profile}（${rules.length} 条规则）`);
    return new FaultInjector(rules);
  }
  return null;
}

function destroySocketSoon(req) {
  // 下一 tick 再销毁，确保已 write 的响应头/前缀进入内核发送缓冲（与真实“正文传输中断”一致）。
  setImmediate(() => {
    try {
      req.socket && req.socket.destroy();
    } catch {
      /* 已关闭 */
    }
  });
}

// 故障注入：按规则制造断线；返回 true 表示响应已由本函数处理。
function injectFault(req, res, rule, bodyObj, statusCode) {
  const body = JSON.stringify(bodyObj);
  const code = statusCode || 200;
  console.log(
    `[fault] 触发故障 ${rule.name || ''} ${rule.fault} ${req.method} ${new URL(req.url, 'https://localhost').pathname}` +
      `（第 ${rule.fired}/${rule.times === undefined ? '∞' : rule.times} 次）`
  );
  switch (rule.fault) {
    case 'truncate': {
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        // 故意声明完整长度，却只写前缀就断：客户端看到“头已到、正文不齐”。
        'content-length': Buffer.byteLength(body),
      });
      const n = Math.max(0, Math.min(Number(rule.partialBytes) || 16, body.length));
      if (n > 0) res.write(body.slice(0, n));
      destroySocketSoon(req);
      break;
    }
    case 'reset-heads': {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.write('{"');
      destroySocketSoon(req);
      break;
    }
    case 'reset': {
      // 不发任何响应字节，直接掐断（受理应答中断、无上传号场景之一）。
      destroySocketSoon(req);
      break;
    }
    case 'stall': {
      // 挂起不响应：等待客户端单次请求超时；服务端不主动断开。
      break;
    }
    default:
      // 未知故障类型：退化为正常响应，避免演示把服务打死。
      sendJson(res, code, bodyObj);
      return false;
  }
  return true;
}

// 所有终端侧 JSON 响应的唯一出口：有故障规则命中则注入断线，否则正常 sendJson。
function sendResponse(req, res, code, obj, faults) {
  if (faults) {
    const rule = faults.match(req);
    if (rule && injectFault(req, res, rule, obj, code)) return;
  }
  sendJson(res, code, obj);
}

module.exports = { FaultInjector, createFaultInjector, sendResponse, PRESETS };
