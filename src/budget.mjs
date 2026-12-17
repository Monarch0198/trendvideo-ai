import { take, checkLimit } from './limits.mjs';
// Integer arithmetic. One unit = 0.0001 USD. Reject unrecognised values,
// never use customer prices as costs or an implicit exchange rate.
export function decimalUnits(value) {
  if (typeof value !== 'string' || !/^\d{1,9}(?:\.\d{1,4})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return Number(whole) * 10000 + Number(fraction.padEnd(4, '0'));
}

function settings(env) {
  const rate = decimalUnits(env.MIXMEDIA_USD_RUB);
  const buffer = decimalUnits(env.MIXMEDIA_BUFFER_RUB);
  if (!rate || buffer === null || !env.MIXMEDIA_API_KEY) return null;
  return { rate, buffer, id: rate + '/' + buffer };
}

// USD liabilities stay in USD. Use the lower of the manual rate and the
// observed implied rate, then haircut by 5% so the RUB buffer buys more USD.
function reserve(cfg, units, rub) {
  let rate = BigInt(cfg.rate);
  if (units >= 10000) {
    const implied = BigInt(rub) * 10000n / BigInt(units);
    // Divergent readings require an operator to check the backup quote.
    if (implied*100n < rate*80n || implied*100n > rate*120n) throw new Error('Divergent rates');
    if (implied < rate) rate = implied;
  }
  rate = rate * 95n / 100n;
  if (!rate) throw new Error('Invalid conversion');
  const held = (BigInt(cfg.buffer)*10000n + rate-1n)/rate;
  if (held > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid buffer');
  return Number(held);
}

export async function canInvoice(env) {
  const cfg = settings(env);
  if (env.MIXMEDIA_MONITOR_ENABLED !== 'true' || !cfg) return false;
  // The cheapest supported job costs 0.058 USD. The SQL trigger checks
  // the exact selected model again in the invoice transaction.
  return Boolean(await env.DB.prepare(`
    SELECT 1 FROM mixmedia_budget WHERE id=1 AND config_id=?
      AND observed_at BETWEEN unixepoch()-120 AND unixepoch()
      AND balance_u-buffer_u-held_u >= 580
  `).bind(cfg.id).first());
}

async function readBalance(env) {
  await take(env.DB, "read");
  const response = await fetch('https://mixmedia.tech/api/v1/user/balance', {
    method: 'GET', headers: { Authorization: 'Bearer ' + env.MIXMEDIA_API_KEY },
    redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(5000)
  });
  await checkLimit(env.DB, 'read', response);
  if (response.status !== 200) throw new Error('Balance unavailable');
  const body = await response.json();
  const units = decimalUnits(body?.data?.balance);
  if (body?.code !== 200 || body.data?.currency !== 'USD' || units === null) {
    throw new Error('Invalid balance');
  }
  if (!['number','string'].includes(typeof body.data.balanceRub)) throw new Error('Invalid RUB type');
  const rub = decimalUnits(String(body.data.balanceRub));
  if (rub === null || (rub === 0) !== (units === 0)) throw new Error('Invalid RUB balance');
  return { units, rub };
}

function rubles(units, rate) {
  const kopecks = BigInt(units) * BigInt(rate) / 1000000n;
  return String(kopecks / 100n) + ',' + String(kopecks % 100n).padStart(2, '0') + ' ₽';
}

function alert(row, cfg) {
  if (row.balance_u == null || !cfg) {
    return ['offline', 'Баланс MixMedia недоступен. Новые реальные оплаты приостановлены.'];
  }
  if (row.held_u == null) return ['unknown', 'Стоимость части заказов неизвестна. Проверьте резервы MixMedia. Оплата приостановлена.'];
  const total = row.rub_u;
  const rate = row.balance_u ? (BigInt(total)*10000n / BigInt(row.balance_u)) : BigInt(cfg.rate);
  const free = Math.max(0, row.balance_u - row.held_u - row.buffer_u);
  const band = total < 3000000 ? 'urgent' : total < 10000000 ? 'low' : 'normal';
  const label = band === 'urgent' ? 'СРОЧНО! Остаток ниже 300 ₽.' : 'Остаток ниже 1000 ₽.';
  return [band, label + ' MixMedia: ' + rubles(total, 10000) +
    '. По заказам зарезервировано ' + rubles(row.held_u, rate) +
    '. Доступно после резерва ' + rubles(free, rate) + '.'];
}

async function notify(env, row, cfg) {
  const [band, text] = alert(row, cfg);
  if (row.alert_band === band) return;
  if (band === 'normal') {
    await env.DB.prepare("UPDATE mixmedia_state SET alert_band='normal', retry_band=NULL WHERE poll_owner=?")
      .bind(row.poll_owner).run();
    return;
  }
  // Serialize delivery under the poll lease. Back off after Telegram errors.
  // A new severity, especially urgent, bypasses the previous band's backoff.
  const claim = await env.DB.prepare(`
    UPDATE mixmedia_state SET retry_band=?,alert_retry_at=unixepoch()+300
    WHERE poll_owner=? AND poll_until>unixepoch()
      AND (retry_band IS NOT ? OR alert_retry_at<=unixepoch())
    RETURNING id
  `).bind(band, row.poll_owner, band).first();
  if (!claim) return;
  try {
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) throw new Error();
    const response = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/sendMessage', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text })
    });
    if (!response.ok || (await response.json()).ok !== true) throw new Error();
    await env.DB.prepare('UPDATE mixmedia_state SET alert_band=?,retry_band=NULL WHERE poll_owner=?')
      .bind(band, row.poll_owner).run();
  } catch {
    // Never log a bot URL, credentials or provider response.
    console.warn('MixMedia alert delivery pending');
  }
}

// Only Cloudflare's scheduled handler polls the provider. Public visitors
// cannot trigger API calls or send Telegram messages.
export async function pollBudget(env) {
  const owner = crypto.randomUUID();
  const lease = await env.DB.prepare(`
    UPDATE mixmedia_state SET poll_owner=?, poll_until=unixepoch()+20
    WHERE id=1 AND poll_until<=unixepoch() RETURNING unixepoch() AS started
  `).bind(owner).first();
  if (!lease) return;
  try {
    const cfg = settings(env);
    let balance = null;
    if (cfg) {
      try {
        const { units, rub } = await readBalance(env);
        balance = { units, rub, buffer: reserve(cfg, units, rub) };
      } catch { /* invalidate last reading immediately */ }
    }
    const saved = await env.DB.prepare(`
      UPDATE mixmedia_state SET balance_u=?, rub_u=?, buffer_u=?, config_id=?, observed_at=?
      WHERE poll_owner=? AND poll_until>unixepoch()
      RETURNING id
    `).bind(balance?.units ?? null, balance?.rub ?? null, balance?.buffer ?? null,
      cfg?.id ?? null, balance === null ? null : lease.started, owner).first();
    if (!saved) return;
    const row = await env.DB.prepare('SELECT * FROM mixmedia_budget WHERE poll_owner=?').bind(owner).first();
    if (row) await notify(env, row, cfg);
  } finally {
    await env.DB.prepare('UPDATE mixmedia_state SET poll_owner=NULL,poll_until=0 WHERE poll_owner=?')
      .bind(owner).run();
  }
}
