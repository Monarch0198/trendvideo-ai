import { createHmac } from 'node:crypto';
import { Buffer } from 'node:buffer';

export const SUPPORT_MAX_BYTES = 65536;
export async function readSupportBody(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) return {status:415};
  const length = request.headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > SUPPORT_MAX_BYTES)) return {status:413};
  if (!request.body) return {status:400};
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > SUPPORT_MAX_BYTES) {
        try { await reader.cancel(); } catch {}
        return {status:413};
      }
      chunks.push(value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
      typeof body.email !== 'string' || typeof body.message !== 'string' ||
      (body.order != null && typeof body.order !== 'string')) return {status:400};
    const email = body.email.trim();
    const message = body.message.trim();
    const order = (body.order || '').trim();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !message || message.length > 5000 ||
      (order && !/^[a-zA-Z0-9_-]{1,100}$/.test(order))) return {status:400};
    return {status:200,email,message,order};
  } catch { return {status:400}; }
  finally { reader.releaseLock(); }
}

// One atomic SQL write checks all three rolling limits across Worker instances.
// Attempts consume capacity even if delivery is rejected or ambiguous.
export const claimSQL = `
 INSERT INTO support_attempts(ip_key,email_key)
 SELECT ?,? WHERE
 (SELECT count(*) FROM support_attempts WHERE at_s>=unixepoch()-3600)<30
 AND (SELECT count(*) FROM support_attempts WHERE ip_key=? AND at_s>=unixepoch()-600)<3
 AND (SELECT count(*) FROM support_attempts WHERE email_key=? AND at_s>=unixepoch()-3600)<5
 RETURNING at_s`;
export async function claimSupport(env,request,email) {
  if (!/^[a-f0-9]{64}$/i.test(env.SUPPORT_RATE_KEY || '')) return 'unavailable';
  const hmac = (kind,value) => createHmac('sha256',Buffer.from(env.SUPPORT_RATE_KEY,'hex'))
    .update(kind+':'+value).digest('hex');
  // Cloudflare sets this header at ingress; ignore user-supplied forwarding headers.
  // Missing/invalid IPs share a conservative bucket. Do not retain raw IP/email.
  const raw = request.headers.get('CF-Connecting-IP') || '';
  const ip = /^[0-9a-f:.]{2,45}$/i.test(raw) ? raw.toLowerCase() : 'unknown';
  const a = hmac('ip',ip), b = hmac('email',email.toLowerCase());
  try {
    const row = await env.DB.prepare(claimSQL).bind(a,b,a,b).first();
    return row ? 'allowed' : 'limited';
  } catch { return 'unavailable'; }
}

export async function purgeSupport(env) {
  await env.DB.prepare('DELETE FROM support_attempts WHERE at_s<unixepoch()-3600').run();
}
