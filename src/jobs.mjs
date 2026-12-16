import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';

export const callbackPath = '/api/mixmedia-callback';

export function configured(env) {
  return /^[\da-f]{64}$/i.test(env.MM_QUEUE_KEY || '') &&
    /^whsec_\S+$/.test(env.MIXMEDIA_WEBHOOK_SECRET || '');
}

// Encrypted temporary staging. Each chunk stays below the D1 row limit.
// GCM authenticates the complete ordered payload and binds it to this attempt.
export async function enqueue(env, claim, orderId, attempt, payload) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(env.MM_QUEUE_KEY,'hex'), iv);
  cipher.setAAD(Buffer.from(attempt));
  const data = Buffer.concat([iv, cipher.update(Buffer.from(JSON.stringify(payload))), cipher.final(),
    cipher.getAuthTag()]).toString('base64');
  const batch = [claim, env.DB.prepare(`
    INSERT INTO mm_queue(attempt,order_id) SELECT generation_attempt_id,id FROM orders
    WHERE id=? AND generation_attempt_id=? AND generation_phase='preparing'
  `).bind(orderId,attempt)];
  const size = 800000;
  for (let offset=0; offset<data.length; offset+=size) {
    batch.push(env.DB.prepare(`INSERT INTO mm_parts(attempt,part,ciphertext)
      SELECT attempt,?,? FROM mm_queue WHERE attempt=?`)
      .bind(offset/size,data.slice(offset,offset+size),attempt));
  }
  const [result] = await env.DB.batch(batch);
  return result.results.length === 1;
}

export async function loadPayload(env, attempt) {
  const rows = await env.DB.prepare('SELECT ciphertext FROM mm_parts WHERE attempt=? ORDER BY part')
    .bind(attempt).all();
  const data = Buffer.from(rows.results.map(r => r.ciphertext).join(''),'base64');
  const cipher = createDecipheriv('aes-256-gcm',Buffer.from(env.MM_QUEUE_KEY,'hex'),data.subarray(0,12));
  cipher.setAAD(Buffer.from(attempt));
  cipher.setAuthTag(data.subarray(-16));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(12,-16)),cipher.final()]).toString());
}

export async function callback(request, env) {
  if (request.method !== 'POST') return new Response(null,{status:405});
  const signature = request.headers.get('X-Signature') || '';
  const stamp = request.headers.get('X-Timestamp') || '';
  if (!/^whsec_\S+$/.test(env.MIXMEDIA_WEBHOOK_SECRET || '') ||
      !/^[a-f0-9]{64}$/i.test(signature) || !/^\d{10}(?:\d{3})?$/.test(stamp) ||
      Math.abs(Date.now()-Number(stamp)*(stamp.length===10 ? 1000 : 1))>300000) {
    return new Response(null,{status:401});
  }
  if (!request.body) return new Response(null,{status:400});
  const bytes = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.length;
    if (size>65536) return new Response(null,{status:413});
    bytes.push(chunk);
  }
  const raw = Buffer.concat(bytes);
  const digest = createHmac('sha256',env.MIXMEDIA_WEBHOOK_SECRET).update(raw).digest();
  if (!timingSafeEqual(digest,Buffer.from(signature,'hex'))) return new Response(null,{status:401});
  let id;
  try {
    const body = JSON.parse(raw.toString());
    id = body?.data?.taskId ?? body?.taskId;
  } catch { /* malformed input */ }
  if (typeof id!=='string' || !id.trim() || id.length>512) return new Response(null,{status:400});
  // Timestamp isn't signed. Coalesce all deliveries permanently per task,
  // even with a replaced timestamp. Only recordInfo may set the result.
  await env.DB.prepare(`
    UPDATE mm_tasks SET webhook_at=unixepoch(),next_check=0
    WHERE task=? AND webhook_at IS NULL AND EXISTS (
      SELECT 1 FROM orders WHERE id=mm_tasks.order_id AND generation_task_id=mm_tasks.task
        AND status='generating' AND payment_provider='robokassa')
  `).bind(id).run();
  return new Response('OK');
}
