'use strict';

// 双向 TLS 接收端（终端侧 API）。
//
// 关键点：TLS 握手只在连接建立时验证证书是否由 CA 签发；
// “证书是否已停用”必须在【每个请求】到达时重新判断——
// 这样即使终端复用早已建立的 HTTPS 连接，停用后的新上传照样被拒绝。
// 而“停用前已受理（accepted）的上传”允许继续收尾（finalize）并取回回执，
// 因此 finalize / receipt 路由【不做】停用检查，只校验上传归属同一证书。
//
// 断线续办配合：
//   - POST /v1/uploads 受理后返回服务端生成的上传号；
//   - POST /v1/uploads/:id/finalize 幂等，断线后用【原上传号】重复调用安全；
//   - GET  /v1/uploads/:id/receipt 只有在收尾完成后才返回【完整回执】，
//     终端必须以该接口 200 且回执字段完整作为“这笔完成”的唯一判据。
//
// 所有响应经 sendResponse 出口：启用故障注入（FAULT_PROFILE/FAULT_RULES）时，
// 可在响应阶段制造“响应头已到、正文未齐即断连”，用于本地断线演示与自测。

const crypto = require('crypto');
const { sendJson, readBody } = require('./util');
const { sendResponse } = require('./fault');

const UUID_RE = /^[0-9a-fA-F-]{36}$/;

async function handleMtlsRequest(req, res, store, faults) {
  const url = new URL(req.url, 'https://localhost');
  const cert = req.socket.getPeerCertificate();
  if (!cert || !cert.fingerprint256) {
    return sendJson(res, 401, { error: 'client certificate required' });
  }
  const fp = cert.fingerprint256;
  const cn = (cert.subject && cert.subject.CN) || 'unknown';
  store.touchCert(fp, cn);

  // 连通性探测：不拦截，但会告知该证书是否已停用（便于演示对照）
  if (req.method === 'GET' && url.pathname === '/v1/ping') {
    return sendResponse(req, res, 200, {
      ok: true,
      cn,
      fingerprint: fp,
      revoked: store.isRevoked(fp),
      now: new Date().toISOString(),
    }, faults);
  }

  // 新上传（受理）—— 停用检查在这里，按请求执行
  if (req.method === 'POST' && url.pathname === '/v1/uploads') {
    if (store.isRevoked(fp)) {
      store.bumpRejected(fp);
      return sendResponse(req, res, 403, {
        error: 'certificate revoked',
        fingerprint: fp,
        hint: '该证书已被网管停用，新上传被拒绝',
      }, faults);
    }
    const raw = await readBody(req);
    let meta = {};
    try {
      meta = JSON.parse(raw.toString('utf8') || '{}');
    } catch {
      return sendResponse(req, res, 400, { error: 'invalid JSON body' }, faults);
    }
    const id = crypto.randomUUID();
    const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
    store.createUpload({
      id,
      fingerprint: fp,
      cn,
      kind: typeof meta.kind === 'string' ? meta.kind.slice(0, 64) : 'unknown',
      tag: typeof meta.tag === 'string' ? meta.tag.slice(0, 64) : null,
      bytes: raw.length,
      sha256,
      status: 'accepted', // 已受理，待收尾
      createdAt: new Date().toISOString(),
      finalizedAt: null,
      receipt: null,
    });
    // 注意：故障注入可能在这一步只发出响应头+部分正文就断连；
    // 此时服务端记录已落库（上面的 createUpload 已完成），终端可能拿到或拿不到上传号。
    return sendResponse(req, res, 201, { uploadId: id, status: 'accepted' }, faults);
  }

  // 收尾（提交）—— 停用前已受理的上传仍可完成；仅校验归属。幂等：重复调用返回同一回执。
  const mFinalize = url.pathname.match(/^\/v1\/uploads\/([0-9a-fA-F-]{36})\/finalize$/);
  if (req.method === 'POST' && mFinalize) {
    const u = store.getUpload(mFinalize[1]);
    if (!u) return sendResponse(req, res, 404, { error: 'upload not found' }, faults);
    if (u.fingerprint !== fp) {
      return sendResponse(req, res, 403, { error: 'upload belongs to a different certificate' }, faults);
    }
    if (u.status === 'finalized') {
      // 幂等：重复收尾直接返回原回执（断线续办会反复调用本接口）
      return sendResponse(req, res, 200, { uploadId: u.id, status: 'finalized', receipt: u.receipt }, faults);
    }
    const issuedAt = new Date().toISOString();
    const receipt = {
      receiptId: crypto.randomUUID(),
      uploadId: u.id,
      sha256: u.sha256,
      bytes: u.bytes,
      issuedAt,
      // HMAC 签收，便于终端校验回执确实出自本接收端
      signature: crypto
        .createHmac('sha256', store.serverSecret())
        .update(`${u.id}.${u.sha256}.${issuedAt}`)
        .digest('hex'),
    };
    // 先落库再发响应：即使响应在传输中断，接收端收尾状态也已确定，
    // 终端可用原上传号重调 finalize / receipt 取回同一回执。
    store.updateUpload(u.id, { status: 'finalized', finalizedAt: issuedAt, receipt });
    return sendResponse(req, res, 200, { uploadId: u.id, status: 'finalized', receipt }, faults);
  }

  // 取回执 —— 同样不做停用检查；只有收尾完成才有完整回执
  const mReceipt = url.pathname.match(/^\/v1\/uploads\/([0-9a-fA-F-]{36})\/receipt$/);
  if (req.method === 'GET' && mReceipt) {
    const u = store.getUpload(mReceipt[1]);
    if (!u) return sendResponse(req, res, 404, { error: 'upload not found' }, faults);
    if (u.fingerprint !== fp) {
      return sendResponse(req, res, 403, { error: 'upload belongs to a different certificate' }, faults);
    }
    if (u.status !== 'finalized') {
      return sendResponse(req, res, 409, { error: 'upload not finalized yet', status: u.status }, faults);
    }
    return sendResponse(req, res, 200, { uploadId: u.id, receipt: u.receipt }, faults);
  }

  return sendJson(res, 404, { error: 'not found' });
}

module.exports = { handleMtlsRequest };
