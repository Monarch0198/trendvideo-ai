// One D1 for every Worker using the account. Include the whole boundary
// second. A lost slot costs throughput, never permission to exceed the limit.
const limits = { upload: [20, 60], create: [20, 10], read: [100, 10] };
export class Busy extends Error {}

export async function take(db, kind) {
  const [cap, seconds] = limits[kind];
  const row = await db.prepare(`
    INSERT INTO mm_slots(kind) SELECT ?
    WHERE (SELECT count(*) FROM mm_slots WHERE kind=? AND at_s>=unixepoch()-?)<?
      AND NOT EXISTS(SELECT 1 FROM mm_pause WHERE kind=? AND until_s>unixepoch())
    RETURNING at_s
  `).bind(kind, kind, seconds, cap, kind).first();
  if (!row) throw new Busy();
}

export async function checkLimit(db, kind, response) {
  if (response.status !== 429) return;
  const raw = response.headers.get('Retry-After') || '';
  const seconds = /^\d+$/.test(raw) ? Number(raw) : Math.ceil((Date.parse(raw)-Date.now())/1000);
  const delay = Math.max(60, Number.isSafeInteger(seconds) ? seconds : 60);
  await db.prepare(`INSERT INTO mm_pause VALUES (?,unixepoch()+?)
    ON CONFLICT(kind) DO UPDATE SET until_s=max(until_s,excluded.until_s)`).bind(kind,delay).run();
  throw new Busy();
}
