import { Buffer } from "node:buffer";
import { readSupportBody, claimSupport, purgeSupport } from "./support.mjs";
import { configured, enqueue, loadPayload, callback, callbackPath } from './jobs.mjs';
import { take, Busy, checkLimit } from './limits.mjs';
import { canInvoice, pollBudget } from "./budget.mjs";
import { pollMonitor, monitorCallback, monitorCallbackPath } from "./monitor.mjs";
import { epochSeconds } from "./sql-time.mjs";
import { credential, rememberOrder, photoKey, httpsUrl } from "./recovery.js";
import { createHash, randomInt, timingSafeEqual } from "node:crypto";

// Offer, privacy and separate consent document Git blob versions. Update both clients and server when documents change.
const CONSENT_VERSION = "074d11971c66c8d971502d0ea7098779cdf03c85:672b6c090ef451ed5d76ee4c86bd6b7dc3b8e608:78ce32829c4ece278ec3e6468c29251008e62f90";
const MAX_IMAGE_DATA_LENGTH = 5_000_000;
const ALLOWED_DURATIONS = new Set([5, 8, 10, 12]);
const ALLOWED_RESOLUTIONS = new Set(["480p", "720p"]);

const PRICES = {
  standard: {
    "5-480p": 29, "5-720p": 49,
    "8-480p": 49, "8-720p": 69,
    "10-480p": 59, "10-720p": 79,
    "12-480p": 69, "12-720p": 89
  },
  custom: {
    "5-480p": 49, "5-720p": 89,
    "8-480p": 79, "8-720p": 139,
    "10-480p": 99, "10-720p": 169,
    "12-480p": 119, "12-720p": 199,
    "15-480p": 149, "15-720p": 269
  },
  animate: {
    "5-480p": 19, "5-720p": 29,
    "8-480p": 29, "8-720p": 39,
    "10-480p": 39, "10-720p": 49,
    "12-480p": 49, "12-720p": 59
  }
};

// The saved order mode fixes the model before payment. Only premium (custom)
// orders may use two reference photos; cheap tariffs never select Seedance 2.
function validPricingImages(mode, count) {
  return Object.hasOwn(PRICES, mode) &&
    Number.isInteger(count) && (count === 1 || (mode === "custom" && count === 2));
}

const SITE_ORIGINS = new Set([
  "https://trendvideo-ai.ru",
  "https://www.trendvideo-ai.ru",
  "https://trendvideo-ai.trendvideo-ai.workers.dev"
]);

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function md5(value) {
  return createHash("md5").update(value).digest("hex").toUpperCase();
}

function json(data, status = 200, origin = "*") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    }
  });
}

function plain(text, status = 200) {
  return new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" }
  });
}

function getOrigin(request, env) {
  const origin = request.headers.get("Origin") || "";
  if (env.STAGE_ORIGIN) return env.STAGE_ORIGIN;
  return SITE_ORIGINS.has(origin) ? origin : "https://trendvideo-ai.ru";
}

function validOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (env.STAGE_ORIGIN) return !origin || (origin === env.STAGE_ORIGIN && origin === new URL(request.url).origin);
  return !origin || SITE_ORIGINS.has(origin);
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a.toUpperCase());
  const y = Buffer.from(b.toUpperCase());
  return x.length === y.length && timingSafeEqual(x, y);
}

function makeToken() {
  return crypto.randomUUID() + crypto.randomUUID();
}


// This switch stops new paid jobs independently of checkout and callbacks.
function generationEnabled(env) {
  return env.PAID_GENERATION_ENABLED === "true" && Boolean(env.MIXMEDIA_API_KEY) && configured(env);
}

function checkoutSettings(env) {
  const login = env.ROBOKASSA_MERCHANT_LOGIN;
  const test = env.ROBOKASSA_MODE !== "live";
  const password1 = test ? env.ROBOKASSA_TEST_PASSWORD_1 : env.ROBOKASSA_PASSWORD_1;
  const password2 = test ? env.ROBOKASSA_TEST_PASSWORD_2 : env.ROBOKASSA_PASSWORD_2;
  const available = Boolean(env.DB && login && password1 && password2 &&
    (test || (generationEnabled(env) && password1 !== env.ROBOKASSA_TEST_PASSWORD_1 &&
      password2 !== env.ROBOKASSA_TEST_PASSWORD_2)));
  return { login, password1, test, available };
}

async function checkoutConfig(request, env) {
  const origin = getOrigin(request, env);
  if (request.method !== "GET" || !validOrigin(request, env)) {
    return json({ error: "Недопустимый запрос" }, 403, origin);
  }
  const { test, available } = checkoutSettings(env);
  return json({ test, available: available && (test || await canInvoice(env)) }, 200, origin);
}

async function createOrder(request, env) {
  const origin = getOrigin(request, env);

  if (!validOrigin(request, env)) {
    return json({ error: "Недопустимый источник запроса" }, 403, origin);
  }

  if (request.method !== "POST") {
    return json({ error: "Метод не поддерживается" }, 405, origin);
  }

  if (!env.DB) {
    return json({ error: "База данных не подключена" }, 500, origin);
  }

  const { login, password1, test, available } = checkoutSettings(env);
  const provider = test ? "robokassa_test" : "robokassa";
  if (!available) {
    return json({ error: "Оплата временно недоступна. Попробуйте позже." }, 503, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Неверный формат данных" }, 400, origin);
  }

  const recovery = body?.recovery === true;
  if (!body || (!test && (!recovery || typeof body.prompt !== "string" || !body.prompt.trim()))) {
    return json({ error: "Обновите страницу и проверьте описание заказа." }, 400, origin);
  }
  // Legacy pages can only create test invoices. A stale page must never
  // silently switch the customer from a test invoice to a real one.
  if ((body.expectedTest !== undefined && body.expectedTest !== test) ||
      (!test && (body.expectedTest !== false || body.confirmLive !== true))) {
    return json({ error: "Проверьте режим оплаты. Обновите страницу и подтвердите сумму." }, 409, origin);
  }
  // A UUID is a public order number, never an access credential. Reuse the
  // orders primary key for idempotency across concurrent copies of a request.
  if ((!test || body.checkoutId !== undefined) &&
      (typeof body.checkoutId !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(body.checkoutId))) {
    return json({ error: "Обновите страницу перед оплатой." }, 400, origin);
  }
  const email = String(body.email || "").trim().toLowerCase();
  const mode = String(body.mode || "standard");
  const duration = Number(body.duration);
  const resolution = String(body.resolution || "");
  const prompt = String(body.prompt || "").trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json({ error: "Укажите правильный email" }, 400, origin);
  }

  if (!Object.hasOwn(PRICES, mode)) {
    return json({ error: "Неизвестный режим видео" }, 400, origin);
  }

  if (!(ALLOWED_DURATIONS.has(duration) || (mode === 'custom' && duration === 15))) {
    return json({ error: "Неверная длительность" }, 400, origin);
  }

  if (!ALLOWED_RESOLUTIONS.has(resolution)) {
    return json({ error: "Неверное качество" }, 400, origin);
  }

  if (prompt.length > 5000) {
    return json({ error: "Слишком длинное описание" }, 400, origin);
  }

  const price = PRICES[mode][`${duration}-${resolution}`];

  if (!price) {
    return json({ error: "Не удалось рассчитать стоимость" }, 400, origin);
  }

  if (!validPricingImages(mode, body.imageCount)) {
    return json({ error: "Проверьте количество фотографий и тариф. Обновите страницу, если используется старая версия сайта." }, 400, origin);
  }
  if (body.expectedPriceRubles !== price) {
    return json({ error: "Цена изменилась. Обновите страницу и проверьте новую стоимость.", amountRubles: price }, 409, origin);
  }

  if (!test) {
    if (body.consentAccepted !== true) {
      return json({ error: "Подтвердите согласие с офертой и ознакомление с политикой конфиденциальности." }, 400, origin);
    }
    if (body.personalDataConsentAccepted !== true) {
      return json({ error: "Подтвердите отдельное согласие на обработку персональных данных." }, 400, origin);
    }
    if (body.consentVersion !== CONSENT_VERSION) {
      return json({ error: "Документы обновились. Обновите страницу и заново подтвердите оба согласия." }, 409, origin);
    }
    if (!await canInvoice(env)) {
      return json({ error: "Оплата временно недоступна. Попробуйте позже." }, 503, origin);
    }
  }

  const orderId = body.checkoutId ?? crypto.randomUUID();
  const accessToken = makeToken();
  const tokenHash = hash(accessToken);
  const amountKopecks = price * 100;

  let invoiceId;
  try {
    // Keep the email in the same transaction as the reserve, consent and
    // order token. Rejected checkouts must leave no new contact record.
    const addUser = env.DB.prepare(`
      INSERT INTO users (id, email, created_at)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT DO NOTHING
    `).bind(crypto.randomUUID(), email);

    // The unique index arbitrates concurrent invoice reservations. Never
    // retry an ambiguous write or return a new link for a repeated order.
    for (let attempt = 0; attempt < 5; attempt++) {
      invoiceId = String(randomInt(100000000, 1000000000));
      try {
        await env.DB.batch([
          addUser,
          env.DB.prepare(`
            INSERT OR ABORT INTO orders
            (id, user_id, amount_kopecks, status, created_at, updated_at,
             email, video_mode, duration, resolution, prompt, payment_provider,
             provider_payment_id, photo_count, photo_key_until)
            VALUES (?, (SELECT id FROM users WHERE email = ?), ?, 'created', datetime('now'), datetime('now'),
                    ?, ?, ?, ?, ?, ?, ?, ?, unixepoch() + 86400)
          `).bind(
            orderId, email, amountKopecks, email, mode, duration, resolution,
            prompt, provider, invoiceId, body.imageCount
          ),
          env.DB.prepare(`
            INSERT INTO order_access_tokens
            (id, order_id, token_hash, expires_at, created_at)
            VALUES (?, ?, ?, datetime('now', '+30 days'), datetime('now'))
          `).bind(crypto.randomUUID(), orderId, tokenHash),
          ...(!test ? [env.DB.prepare(`
            INSERT INTO order_consents (order_id, document_version, purpose, accepted_at, offer_accepted, data_accepted)
            VALUES (?, ?, 'video_order', unixepoch(), 1, 1)
          `).bind(orderId, CONSENT_VERSION)] : [])
        ]);
        break;
      } catch (error) {
        const existing = await env.DB.prepare("SELECT 1 FROM orders WHERE id = ?").bind(orderId).first();
        if (existing) {
          return json({ error: "Заказ уже создан. Проверьте его статус перед оплатой." }, 409, origin);
        }
        if (error.message.includes("MIXMEDIA_UNAVAILABLE")) {
          return json({ error: "Оплата выбранного видео временно недоступна. Попробуйте позже." }, 503, origin);
        }
        if (attempt === 4 || !/UNIQUE constraint failed: orders[.]provider_payment_id\b/.test(error.message)) {
          throw error;
        }
      }
    }
  } catch {
    return json({ error: "Не удалось создать заказ" }, 500, origin);
  }

  const amount = price.toFixed(2);
  const signature = md5(
    `${login}:${amount}:${invoiceId}:${password1}`
  );
  const description = encodeURIComponent(
    (test ? "Тестовый заказ TrendVideo AI " : "Заказ TrendVideo AI ") + invoiceId
  );

  const paymentUrl =
    "https://auth.robokassa.ru/Merchant/Index.aspx" +
    `?MerchantLogin=${encodeURIComponent(login)}` +
    `&OutSum=${amount}` +
    `&InvId=${invoiceId}` +
    `&Description=${description}` +
    `&SignatureValue=${signature}` +
    `&Email=${encodeURIComponent(email)}` +
    (test ? "&IsTest=1" : "") +
    "&Culture=ru";

  const response = json({
    orderId,
    ...(recovery ? {} : { accessToken }),
    amountRubles: price,
    amountKopecks,
    paymentUrl,
    status: "created",
    test
  }, 200, origin);
  return recovery ? rememberOrder(response, orderId, accessToken) : response;
}

async function createTestOrder(request, env) {
  const origin = getOrigin(request, env);

  if (!validOrigin(request, env)) {
    return json({ error: "Недопустимый источник запроса" }, 403, origin);
  }

  if (request.method !== "POST") {
    return json({ error: "Метод не поддерживается" }, 405, origin);
  }

  if (!env.DB || !env.TRENDVIDEO_ACCESS_CODE) {
    return json({ error: "Тестовый режим не настроен" }, 503, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Неверный формат данных" }, 400, origin);
  }

  if (!safeEqual(String(body.accessCode || ""), env.TRENDVIDEO_ACCESS_CODE)) {
    return json({ error: "Неверный тестовый код" }, 403, origin);
  }

  const email = String(body.email || "").trim().toLowerCase();
  const mode = String(body.mode || "standard");
  const duration = Number(body.duration);
  const resolution = String(body.resolution || "");
  const prompt = String(body.prompt || "").trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json({ error: "Укажите правильный email" }, 400, origin);
  }

  if (!Object.hasOwn(PRICES, mode) ||
      !(ALLOWED_DURATIONS.has(duration) || (mode === 'custom' && duration === 15)) ||
      !ALLOWED_RESOLUTIONS.has(resolution) ||
      !prompt || prompt.length > 5000) {
    return json({ error: "Проверьте параметры заказа" }, 400, origin);
  }

  const price = PRICES[mode][`${duration}-${resolution}`];
  if (!price) {
    return json({ error: "Не удалось рассчитать стоимость" }, 400, origin);
  }

  const orderId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const accessToken = makeToken();

  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO users (id, email, created_at) VALUES (?, ?, datetime('now'))"
      ).bind(userId, email),

      env.DB.prepare(`
        INSERT INTO orders
        (id, user_id, amount_kopecks, status, created_at, updated_at,
         email, video_mode, duration, resolution, prompt, payment_provider)
        VALUES (?, ?, ?, 'paid', datetime('now'), datetime('now'),
                ?, ?, ?, ?, ?, 'test')
      `).bind(
        orderId, userId, price * 100,
        email, mode, duration, resolution, prompt
      ),

      env.DB.prepare(`
        INSERT INTO order_access_tokens
        (id, order_id, token_hash, expires_at, created_at)
        VALUES (?, ?, ?, datetime('now', '+30 days'), datetime('now'))
      `).bind(crypto.randomUUID(), orderId, hash(accessToken))
    ]);
  } catch {
    return json({ error: "Не удалось создать тестовый заказ" }, 500, origin);
  }

  return json({
    orderId,
    accessToken,
    amountRubles: price,
    status: "paid",
    test: true
  }, 200, origin);
}

async function validateGeneration(request, env) {
  const origin = getOrigin(request, env);

  if (!validOrigin(request, env)) {
    return json({ error: "Недопустимый источник запроса" }, 403, origin);
  }

  if (request.method !== "POST") {
    return json({ error: "Метод не поддерживается" }, 405, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Неверный формат данных" }, 400, origin);
  }

  const mode = String(body.mode || "");
  const duration = Number(body.duration);
  const resolution = String(body.resolution || "");
  const prompt = String(body.prompt || "").trim();
  const images = Array.isArray(body.images) ? body.images : [];

  if (!Object.hasOwn(PRICES, mode)) {
    return json({ error: "Неизвестный режим видео" }, 400, origin);
  }

  if (!(ALLOWED_DURATIONS.has(duration) || (mode === 'custom' && duration === 15))) {
    return json({ error: "Неверная длительность" }, 400, origin);
  }

  if (!ALLOWED_RESOLUTIONS.has(resolution)) {
    return json({ error: "Неверное качество" }, 400, origin);
  }

  if (!prompt || prompt.length > 5000) {
    return json({ error: "Проверьте описание видео" }, 400, origin);
  }

  if (!validPricingImages(mode, images.length)) {
    return json({ error: "Для двух фотографий нужен премиум-тариф. Проверьте параметры заказа." }, 400, origin);
  }

  for (const image of images) {
    if (
      typeof image !== "string" ||
      image.length > MAX_IMAGE_DATA_LENGTH ||
      !/^data:image\/(jpeg|png|webp);base64,/i.test(image)
    ) {
      return json({ error: "Проверьте формат или размер фотографии" }, 400, origin);
    }
  }

  return json({
    success: true,
    test: true,
    status: "validated",
    message: "Проверка пройдена. Платная генерация не запускалась.",
    mode,
    duration,
    resolution,
    imageCount: images.length,
    promptLength: prompt.length
  }, 200, origin);
}

// A blank support reference cannot confirm a technical failure. Apply the
// same condition when showing the retry and when claiming it atomically.
const verifiedTicket = "length(trim(technical_ticket, char(9,10,11,12,13,32,160))) > 0";

// Read-only editor authorization. No job polling, provider calls or arbitrary media URLs.
async function soundSource(request,env) {
  const origin=getOrigin(request,env);
  const deny=()=>json({error:'Нет доступа к готовому видео.'},403,origin);
  if (request.method!=='POST' || !validOrigin(request,env) ||
      request.headers.get('Origin')!==new URL(request.url).origin ||
      request.headers.get('Content-Type')?.split(';')[0]!=='application/json') return deny();
  const body=await request.json().catch(()=>null);
  const id=body?.orderId;
  if (typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) return deny();
  const token=credential(request,id,body.accessToken);
  if (typeof token!=='string' || !token) return deny();
  const row=await env.DB.prepare(`
    SELECT o.video_url,o.duration FROM orders o
    JOIN order_access_tokens a ON a.order_id=o.id
    WHERE o.id=? AND a.token_hash=? AND ${epochSeconds('a.expires_at')}>unixepoch()
      AND o.payment_provider='robokassa' AND o.status='completed'
      AND o.generation_task_id IS NOT NULL AND o.video_url_until>unixepoch()
      AND EXISTS(SELECT 1 FROM payment_events e WHERE e.provider='robokassa'
        AND e.status='paid' AND e.provider_event_id='robokassa-'||o.provider_payment_id)
  `).bind(id,hash(token)).first();
  if (!row || !httpsUrl(row.video_url)) return deny();
  return json({videoUrl:row.video_url,duration:row.duration},200,origin);
}

async function getOrder(request, env) {
  const origin = getOrigin(request, env);
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  // Older cached clients used a query parameter. New requests keep the
  // order credential out of URLs and access logs.
  if (request.method !== "GET" || !validOrigin(request, env)) {
    return json({ error: "Недопустимый запрос" }, 403, origin);
  }
  const token = credential(request, id, url.searchParams.get("token"));

  if (!id || !token) return json({ error: "Не указан заказ или ключ доступа" }, 400, origin);

  const access = await env.DB.prepare(`
    SELECT ${epochSeconds("expires_at")} - unixepoch() AS remaining FROM order_access_tokens
    WHERE order_id = ? AND token_hash = ?
      AND ${epochSeconds("expires_at")} > unixepoch()
  `).bind(id, hash(token)).first();

  if (!access) return json({ error: "Заказ не найден или срок доступа истёк" }, 403, origin);

  const order = await env.DB.prepare(`
    SELECT id, amount_kopecks, status, video_mode, duration,
           resolution, generation_task_id, payment_provider, photo_count,
           generation_started_at, generation_phase
    FROM orders WHERE id = ?
  `).bind(id).first();

  if (!order) return json({ error: "Заказ не найден" }, 404, origin);

  const canRetry = order.status === 'failed' && order.payment_provider === 'robokassa' &&
    generationEnabled(env) && Boolean(await env.DB.prepare(`
      SELECT 1 FROM mm_tasks WHERE order_id=? AND task=? AND refund_verified IS NOT NULL
       AND ${verifiedTicket} AND retry_attempt IS NULL
       AND NOT EXISTS (SELECT 1 FROM mm_tasks WHERE order_id=? AND retry_attempt IS NOT NULL)
    `).bind(id,order.generation_task_id,id).first());
  const response = json({
    canRetry,
    orderId: order.id,
    test: ["robokassa_test", "test"].includes(order.payment_provider),
    generationEnabled: generationEnabled(env),
    canStart: generationEnabled(env) && order.payment_provider === "robokassa" && order.status === "paid" &&
      order.generation_task_id === null,
    photoCount: order.photo_count,
    generationStartedAt: order.generation_started_at,
    generationPhase: order.generation_phase,
    amountKopecks: order.amount_kopecks,
    amountRubles: order.amount_kopecks / 100,
    status: order.status,
    mode: order.video_mode,
    duration: order.duration,
    resolution: order.resolution,
    requestId: order.generation_task_id
  }, 200, origin);
  // Upgrade a legacy sessionStorage client without extending its database TTL.
  return request.headers.has("Authorization")
    ? rememberOrder(response, id, token, access.remaining)
    : response;
}

async function orderPhotoKey(request, env) {
  const origin = getOrigin(request, env);
  if (request.method !== "POST" || !validOrigin(request, env) || !env.DB) {
    return json({ error: "Недопустимый запрос" }, 403, origin);
  }
  const { orderId } = await request.json().catch(() => null) ?? {};
  const token = credential(request, orderId);
  if (!token || typeof orderId !== "string") {
    return json({ error: "Для восстановления заказа разрешите cookie." }, 403, origin);
  }
  const order = await env.DB.prepare(`
    SELECT o.photo_key_until, o.photo_count FROM orders AS o
    JOIN order_access_tokens AS a ON a.order_id = o.id
    WHERE o.id = ? AND a.token_hash = ? AND ${epochSeconds("a.expires_at")} > unixepoch()
      AND o.photo_key_until > unixepoch() AND o.generation_task_id IS NULL
      AND (o.status = 'created' OR (o.status = 'paid' AND o.payment_provider = 'robokassa'))
  `).bind(orderId, hash(token)).first();
  if (!order) return json({ error: "Фотографии недоступны" }, 403, origin);
  return json({
    key: photoKey(token, orderId), expiresAt: order.photo_key_until * 1000, count: order.photo_count
  }, 200, origin);
}

async function robokassaResult(request, env) {
  if (request.method !== "POST") {
    return plain("Method Not Allowed", 405);
  }

  if (!env.DB) {
    return plain("Database unavailable", 503);
  }

  const form = await request.formData().catch(() => null);
  if (!form || ["InvId", "OutSum", "SignatureValue"].some(field =>
    form.getAll(field).length !== 1 || typeof form.get(field) !== "string")) {
    return plain("Bad request", 400);
  }

  const outSum = String(form.get("OutSum") || "");
  const invoiceId = String(form.get("InvId") || "");
  const signature = String(form.get("SignatureValue") || "");

  if (!outSum || !invoiceId || !signature) {
    return plain("Bad request", 400);
  }

  // Refuse ambiguous notifications even during a partial migration.
  const { results } = await env.DB.prepare(`
    SELECT id, amount_kopecks, status, payment_provider
    FROM orders
    WHERE provider_payment_id = ? AND provider_payment_id <> ''
    LIMIT 2
  `).bind(invoiceId).all();
  if (results.length > 1) return plain("Ambiguous invoice", 409);
  const order = results[0];

  if (!order) {
    return plain("Order not found", 404);
  }

  if (!["robokassa", "robokassa_test"].includes(order.payment_provider)) {
    return plain("Unknown payment provider", 400);
  }
  const isTest = order.payment_provider === "robokassa_test";

  const password2 = isTest
    ? env.ROBOKASSA_TEST_PASSWORD_2
    : env.ROBOKASSA_PASSWORD_2;

  if (!password2 || (!isTest && password2 === env.ROBOKASSA_TEST_PASSWORD_2)) {
    return plain("Payment password not configured", 503);
  }

  const expected = md5(`${outSum}:${invoiceId}:${password2}`);

  if (!safeEqual(signature, expected)) {
    return plain("Bad signature", 403);
  }

  // Robokassa may pad the decimal part with zeroes. Never round a
  // different signed amount to the invoice price.
  const amount = /^(\d+)(?:\.(\d{1,2})0*)?$/.exec(outSum);
  if (!amount) return plain("Wrong amount", 400);
  const paidKopecks = Number(amount[1] + (amount[2] || "").padEnd(2, "0"));
  if (!Number.isSafeInteger(paidKopecks) || paidKopecks !== order.amount_kopecks) {
    return plain("Wrong amount", 400);
  }

  const eventId = `robokassa-${invoiceId}`;

  try {
    await env.DB.batch([
      env.DB.prepare(`
        INSERT OR IGNORE INTO payment_events
        (id, provider, provider_event_id, status, created_at)
        VALUES (?, 'robokassa', ?, 'paid', datetime('now'))
      `).bind(crypto.randomUUID(), eventId),
      env.DB.prepare(`
        UPDATE orders SET status = 'paid', updated_at = datetime('now')
        WHERE id = ? AND status = 'created'
      `).bind(order.id)
    ]);
  } catch {
    return plain("Database error", 500);
  }

  return plain(`OK${invoiceId}`);
}

function pendingStart(origin, status = 409) {
  return json({
    status: "START_PENDING",
    error: "Запуск ещё не подтверждён. Повторный запуск заблокирован. Если статус не изменится, обратитесь в поддержку."
  }, status, origin);
}

// Never follow a redirect with credentials or replay a paid POST.
async function mixMedia(path, env, kind, options = {}) {
  const apiKey = env.MIXMEDIA_API_KEY;
  if (kind !== 'create') await take(env.DB, kind);
  const response = await fetch(`https://mixmedia.tech/api/v1/${path}`, {
    ...options,
    headers: { ...options.headers, Authorization: `Bearer ${apiKey}` },
    redirect: "manual",
    signal: AbortSignal.timeout(30_000)
  });
  await checkLimit(env.DB,kind,response);
  if (!response.ok) throw new Error("MixMedia request failed");
  const data = await response.json();
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      (data.code != null && Number(data.code) !== 200)) {
    throw new Error("Invalid MixMedia response");
  }
  return data;
}

async function startGeneration(request, env) {
  const origin = getOrigin(request, env);

  if (!validOrigin(request, env)) {
    return json({ error: "Недопустимый источник запроса" }, 403, origin);
  }

  if (request.method !== "POST") {
    return json({ error: "Метод не поддерживается" }, 405, origin);
  }

  if (!env.DB) {
    return json({ error: "База данных не подключена" }, 503, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Неверный формат данных" }, 400, origin);
  }

  const orderId = body?.orderId;
  const accessToken = credential(request, orderId, body?.accessToken);
  if (typeof orderId !== "string" || !orderId || typeof accessToken !== "string" || !accessToken) {
    return json({ error: "Нет данных заказа" }, 400, origin);
  }

  const access = await env.DB.prepare(`
    SELECT order_id FROM order_access_tokens
    WHERE order_id = ? AND token_hash = ?
      AND ${epochSeconds("expires_at")} > unixepoch()
  `).bind(orderId, hash(accessToken)).first();

  if (!access) {
    return json({ error: "Нет доступа к заказу" }, 403, origin);
  }

  const order = await env.DB.prepare(`
    SELECT status, generation_task_id, payment_provider, video_mode,
           amount_kopecks, duration, resolution, prompt, photo_count
    FROM orders WHERE id = ?
  `).bind(orderId).first();

  if (!order) {
    return json({ error: "Заказ не найден" }, 404, origin);
  }
  if (order.payment_provider !== "robokassa") {
    return json({
      error: "Платная генерация доступна только для реальных заказов Robokassa"
    }, 403, origin);
  }

  const retry = body.confirmRetry === true && order.status === 'failed' &&
    Boolean(order.generation_task_id) && body.failedTask === order.generation_task_id;
  if (!retry && order.generation_task_id && ["generating", "completed", "failed"].includes(order.status)) {
    return json({
      requestId: order.generation_task_id,
      status: order.status === "generating" ? "IN_PROGRESS" : order.status.toUpperCase()
    }, 200, origin);
  }

  if (!retry && (order.status === "generating" || order.generation_task_id != null)) {
    return pendingStart(origin);
  }

  if (!retry && order.status !== "paid") {
    return json({
      error: "Сначала необходимо оплатить заказ"
    }, 402, origin);
  }

  if (!generationEnabled(env)) {
    return json({ status: "GENERATION_PAUSED", error: "Запуск временно приостановлен. Заказ оплачен." }, 503, origin);
  }

  const images = Array.isArray(body.images) ? body.images : [];

  if (!validPricingImages(order.video_mode, images.length) ||
      (order.photo_count != null && images.length !== order.photo_count)) {
    return json({ error: "Количество фотографий не соответствует оплаченному тарифу." }, 400, origin);
  }
  const requiredPrice = PRICES[order.video_mode][`${order.duration}-${order.resolution}`];
  const paidKopecks = Number(order.amount_kopecks);
  if (!requiredPrice || !Number.isSafeInteger(paidKopecks) || paidKopecks < requiredPrice * 100) {
    return json({ error: "Стоимость заказа не соответствует тарифу генерации. Обратитесь в поддержку." }, 409, origin);
  }

  for (const image of images) {
    if (
      typeof image !== "string" ||
      image.length > MAX_IMAGE_DATA_LENGTH ||
      !/^data:image\/(jpeg|png|webp);base64,/i.test(image)
    ) {
      return json({
        error: "Формат фотографии не поддерживается или файл слишком большой"
      }, 400, origin);
    }
  }

  const prompt = String(order.prompt || body.prompt || "").trim();

  if (!prompt || prompt.length > 5000) {
    return json({
      error: "Не указано описание видео"
    }, 400, origin);
  }

  // Claim the paid order atomically before any external request.
  // Reuse the existing 'generating' status; a null task ID means submission
  // is pending or uncertain. Only the leased queue owner can submit.
  const attempt = crypto.randomUUID();
  if (retry && !await canInvoice(env)) return json({ status: 'RETRY_PAUSED' },409,origin);
  const claim = env.DB.prepare(`
    UPDATE orders
    SET status='generating', updated_at=datetime('now'),
        generation_attempt_id=?, generation_phase='preparing',
        generation_started_at=datetime('now'), submission_started_at=NULL
        ${retry ? ', generation_task_id=NULL' : ''}
    WHERE id=? AND ${retry ? `status='failed' AND generation_task_id=?
        AND EXISTS(SELECT 1 FROM mm_tasks WHERE order_id=orders.id AND task=orders.generation_task_id
          AND refund_verified IS NOT NULL AND ${verifiedTicket} AND retry_attempt IS NULL)
        AND NOT EXISTS(SELECT 1 FROM mm_tasks WHERE order_id=orders.id AND retry_attempt IS NOT NULL)`
        : "status='paid' AND generation_task_id IS NULL"}
      AND payment_provider='robokassa' AND amount_kopecks=? AND video_mode=? AND duration=? AND resolution=?
      AND EXISTS (
        SELECT 1 FROM order_access_tokens
        WHERE order_id=orders.id AND token_hash=? AND ${epochSeconds("expires_at")} > unixepoch()
      ) RETURNING id
  `).bind(attempt,orderId,...(retry ? [order.generation_task_id] : []),
    paidKopecks,order.video_mode,order.duration,order.resolution,hash(accessToken));
  try {
    if (!await enqueue(env,claim,orderId,attempt,{ images, prompt })) return pendingStart(origin);
  } catch (error) {
    if (retry && String(error).includes('MIXMEDIA_UNAVAILABLE')) {
      return json({ status: 'RETRY_PAUSED' },409,origin);
    }
    throw error;
  }
  return dispatchJob(env,attempt,origin);
}

async function dispatchJob(env, attempt, origin) {
  const owner = crypto.randomUUID();
  const lease = await env.DB.prepare(`
    UPDATE mm_queue SET owner=?, lease=unixepoch()+120
    WHERE attempt=? AND due<=unixepoch() AND lease<=unixepoch() AND expires>unixepoch()
    RETURNING order_id
  `).bind(owner,attempt).first();
  if (!lease) return pendingStart(origin);
  const orderId = lease.order_id;
  const order = await env.DB.prepare(`
    SELECT video_mode,duration,resolution FROM orders WHERE id=? AND generation_attempt_id=?
      AND payment_provider='robokassa' AND status='generating' AND generation_task_id IS NULL
      AND submission_started_at IS NULL AND generation_phase='preparing'
  `).bind(orderId,attempt).first();
  if (!order) return pendingStart(origin);
  let submissionAttempted = false;
  try {
    const { images, prompt } = await loadPayload(env,attempt);
    const uploadedImages = [];

    for (const dataUrl of images) {
      const match = dataUrl.match(
        /^data:image\/(jpeg|png|webp);base64,(.+)$/i
      );

      const mime = match[1].toLowerCase();
      const binary = Buffer.from(atob(match[2]), 'latin1');

      const ext = mime === "jpeg" ? "jpg" : mime;

      const file = new FormData();
      file.append(
        "file",
        new Blob([binary], { type: `image/${mime}` }),
        `photo.${ext}`
      );

      const uploadData = await mixMedia("files/upload", env, "upload", {
        method: "POST",
        body: file
      });
      const imageUrl = uploadData.data?.url || uploadData.url;
      if (typeof imageUrl !== "string" || !/^https:\/\//i.test(imageUrl)) {
        throw new Error("Missing upload URL");
      }
      uploadedImages.push(imageUrl);
    }

    const useSeedance2 = order.video_mode === "custom";

    const model = useSeedance2
      ? "seedance-2.0-fast"
      : "seedance-1.0-pro-fast";

    const input = {
      prompt,
      duration: String(order.duration),
      resolution: order.resolution,
      aspect_ratio: "9:16",
      output_format: "mp4"
    };

    if (useSeedance2) {
      input.image_urls = uploadedImages;
    } else {
      input.first_frame_url = uploadedImages[0];
    }

    // Once a submission is attempted, never automatically release the claim:
    // a timeout or ambiguous provider response may hide an accepted paid job.
    // Commit the irreversible boundary before making the paid request.
    // A worker resumed after manual reconciliation must not submit or unlock.
    const payload = JSON.stringify({ model, input, callBackUrl: "https://trendvideo-ai.ru" + callbackPath });
    await take(env.DB,'create');
    const transition = await env.DB.prepare(`
      UPDATE orders SET generation_phase = 'submitting', submission_started_at = datetime('now')
      WHERE id = ? AND generation_attempt_id = ? AND generation_phase = 'preparing'
        AND status = 'generating' AND generation_task_id IS NULL
        AND submission_started_at IS NULL AND EXISTS (
          SELECT 1 FROM mm_queue WHERE attempt=? AND owner=? AND lease>unixepoch() AND expires>unixepoch()
        ) RETURNING id
    `).bind(orderId,attempt,attempt,owner).first();
    if (!transition) return pendingStart(origin);
    submissionAttempted = true;
    const createData = await mixMedia("jobs/createTask", env, "create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": attempt },
      body: payload
    });
    const taskId = createData.data?.taskId || createData.taskId;
    if (typeof taskId !== "string" || !taskId.trim()) {
      return pendingStart(origin, 502);
    }

    try {
      const saved = await env.DB.prepare(`
        UPDATE orders
        SET generation_task_id = ?, generation_phase = 'linked',
            photo_key_until = NULL, updated_at = datetime('now')
        WHERE id = ? AND status = 'generating'
          AND generation_task_id IS NULL AND generation_attempt_id = ?
          AND generation_phase = 'submitting'
        RETURNING id
      `).bind(taskId, orderId, attempt).first();
      if (!saved) {
        throw new Error("Generation task was not saved");
      }
    } catch {
      // Reconcile using the persisted attempt, never log provider-controlled data.
      console.error("Generation task requires reconciliation");
      return pendingStart(origin, 503);
    }

    return json({
      requestId: taskId,
      status: "IN_QUEUE"
    }, 200, origin);
  } catch (error) {
    if (submissionAttempted) return pendingStart(origin, 502);
    if (error instanceof Busy) {
      await env.DB.prepare('UPDATE mm_queue SET lease=0,due=unixepoch()+60 WHERE attempt=? AND owner=?')
        .bind(attempt,owner).run();
      return json({status:'QUEUED'},202,origin);
    }

    // Only the owner of the claim can reach this branch, before createTask.
    // Never use a timer to reopen a possibly submitted order.
    try {
      const released = await env.DB.prepare(`
        UPDATE orders
        SET status = 'paid', updated_at = datetime('now'),
            generation_phase = NULL, generation_attempt_id = NULL, generation_started_at = NULL
        WHERE id = ? AND status = 'generating'
          AND generation_task_id IS NULL AND generation_attempt_id = ?
          AND generation_phase = 'preparing' AND submission_started_at IS NULL
          AND EXISTS (SELECT 1 FROM mm_queue WHERE attempt=? AND owner=?) RETURNING id
      `).bind(orderId, attempt,attempt,owner).first();
      if (!released) return pendingStart(origin, 503);
    } catch {
      return pendingStart(origin, 503);
    }
    return json({
      error: "Не удалось загрузить фотографии. Попробуйте ещё раз.",
      status: "UPLOAD_FAILED"
    }, 502, origin);
  }
}

// A late poll must not overwrite a terminal result or report a stale transition.
async function finishGeneration(db, orderId, order, status, videoUrl = null) {
  const saved = await db.prepare(`
    UPDATE orders
    SET status = ?, updated_at = datetime('now'), video_url = ?,
        video_url_until = CASE WHEN ? IS NULL THEN NULL ELSE unixepoch() + 86400 END
    WHERE id = ? AND status = 'generating' AND generation_task_id = ?
    RETURNING id
  `).bind(status, videoUrl, videoUrl, orderId, order.generation_task_id).first();
  if (saved) return true;
  const current = await db.prepare(`
    SELECT status FROM orders WHERE id = ? AND generation_task_id = ?
  `).bind(orderId, order.generation_task_id).first();
  return current?.status === status;
}

async function generationStatus(request, env) {
  const origin = getOrigin(request, env);

  if (!validOrigin(request, env)) {
    return json({ error: "Недопустимый источник запроса" }, 403, origin);
  }

  if (request.method !== "POST") {
    return json({ error: "Метод не поддерживается" }, 405, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Неверный формат данных" }, 400, origin);
  }

  const orderId = body?.orderId;
  const accessToken = credential(request, orderId, body?.accessToken);
  if (typeof orderId !== "string" || !orderId || typeof accessToken !== "string" || !accessToken) {
    return json({ error: "Нет данных заказа" }, 400, origin);
  }

  if (!env.DB) {
    return json({ error: "База данных не подключена" }, 503, origin);
  }

  const access = await env.DB.prepare(`
    SELECT order_id FROM order_access_tokens
    WHERE order_id = ? AND token_hash = ?
      AND ${epochSeconds("expires_at")} > unixepoch()
  `).bind(orderId, hash(accessToken)).first();

  if (!access) {
    return json({ error: "Нет доступа к заказу" }, 403, origin);
  }

  const order = await env.DB.prepare(`
    SELECT status, generation_task_id,
           CASE WHEN video_url_until > unixepoch() THEN video_url END AS video_url
    FROM orders WHERE id = ?
  `).bind(orderId).first();

  if (order?.status === "generating" && !order.generation_task_id) {
    return pendingStart(origin);
  }

  if (!order || !order.generation_task_id) {
    return json({
      error: "Генерация ещё не запущена"
    }, 404, origin);
  }

  if (order.status === "completed") {
    return httpsUrl(order.video_url)
      ? json({ status: "COMPLETED", videoUrl: order.video_url }, 200, origin)
      : json({ status: "VIDEO_EXPIRED" }, 200, origin);
  }
  if (!env.MIXMEDIA_API_KEY) return json({ error: "Сервис недоступен" }, 503, origin);
  return checkTask(env,orderId,order,origin);
}

async function checkTask(env,orderId,order,origin) {
  let data;
  try {
    data = await mixMedia(
      `jobs/recordInfo?taskId=${encodeURIComponent(order.generation_task_id)}`,
      env, "read"
    );
  } catch {
    return json({ error: "Не удалось проверить статус генерации" }, 502, origin);
  }

  const task = data.data || data;
  if (task.taskId !== order.generation_task_id) {
    return json({ error: "Сервис вернул другое задание. Обратитесь в поддержку." }, 502, origin);
  }
  const state = String(task.state || task.status || "").toLowerCase();

  if (state === "fail" || state === "failed" || state === "failure") {
    if (!await finishGeneration(env.DB, orderId, order, "failed")) {
      return json({ error: "Статус заказа изменился. Обновите страницу." }, 409, origin);
    }

    if (task.state === 'fail' && task.refunded === true && task.creditsConsumed === 0 && task.costUsd === 0) {
      await env.DB.prepare(`
        UPDATE mm_tasks SET refund_verified=unixepoch() WHERE task=? AND order_id=? AND refund_verified IS NULL
          AND EXISTS (SELECT 1 FROM orders WHERE id=? AND generation_task_id=? AND status='failed')
      `).bind(task.taskId,orderId,orderId,task.taskId).run();
    }
    return json({
      status: "FAILED",
      error: "Ошибка генерации. Обратитесь в поддержку."
    }, 200, origin);
  }

  if (state === "success" || state === "completed") {
    let result = task.resultJson || {};

    if (typeof result === "string") {
      try {
        result = JSON.parse(result);
      } catch {
        result = {};
      }
    }

    const videoUrl =
      result?.videos?.[0]?.url ||
      result?.video_url ||
      result?.videoUrl ||
      result?.resultUrls?.[0] ||
      task.output?.video_url ||
      task.output?.videoUrl ||
      task.videoUrl ||
      task.video_url;

    if (!httpsUrl(videoUrl)) {
      return json({
        status: "IN_PROGRESS"
      }, 200, origin);
    }

    if (!await finishGeneration(env.DB, orderId, order, "completed", videoUrl)) {
      return json({ error: "Статус заказа изменился. Обновите страницу." }, 409, origin);
    }

    // Concurrent status checks must return the first stored completion.
    const saved = await env.DB.prepare("SELECT video_url FROM orders WHERE id=? AND status='completed' AND generation_task_id=? AND video_url_until>unixepoch()").bind(orderId,order.generation_task_id).first();
    return httpsUrl(saved?.video_url) ? json({status:"COMPLETED",videoUrl:saved.video_url},200,origin) : json({status:"VIDEO_EXPIRED"},200,origin);
  }

  return json({
    status: state ? state.toUpperCase() : "IN_PROGRESS"
  }, 200, origin);
}

async function sendSupportMessage(request, env) {
  const origin = getOrigin(request, env);
  if (!validOrigin(request, env)) return json({ error: "Недопустимый источник запроса" }, 403, origin);
  if (request.method !== "POST") return json({ error: "Метод не поддерживается" }, 405, origin);
  if (!env.RESEND_API_KEY) return json({ error: "Почта поддержки пока не настроена" }, 503, origin);

  const input = await readSupportBody(request);
  if (input.status !== 200) return json({ error: "Проверьте формат, размер и поля сообщения" }, input.status, origin);
  const {email,message,order:orderNumber} = input;
  const claim = await claimSupport(env,request,email);
  if (claim === 'limited') return json({ error: "Слишком много обращений. Повторите попытку позже или напишите на email поддержки." }, 429, origin);
  if (claim !== 'allowed') return json({ error: "Форма поддержки временно недоступна. Напишите на email поддержки." }, 503, origin);

  // Workers on this compatibility date support manual redirects. A 3xx
  // is a failed delivery; never forward credentials or retry ambiguous mail.
  let response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: "TrendVideo AI <onboarding@resend.dev>",
        to: ["trendvideo.support@gmail.com"],
        reply_to: email,
        subject: "Сообщение поддержки TrendVideo AI",
        text: orderNumber ? `Номер заказа: ${orderNumber}\n\n${message}` : message
      })
    });
  } catch {
    return json({ error: "Не удалось подтвердить отправку сообщения. Напишите на email поддержки." }, 502, origin);
  }

  if (!response.ok) return json({ error: "Не удалось отправить сообщение" }, 502, origin);
  return json({ success: true, ok: true }, 200, origin);
}

// The browser may disappear at any point after the enqueue transaction.
// Lease expiry permits another upload worker, never a second paid submission.
async function drain(env) {
  const db = env.DB;
  await db.prepare('DELETE FROM mm_slots WHERE at_s<unixepoch()-61').run();
  await db.prepare(`
    UPDATE orders SET status='paid',generation_phase=NULL,generation_attempt_id=NULL,
      generation_started_at=NULL,updated_at=datetime('now')
    WHERE status='generating' AND generation_phase='preparing' AND submission_started_at IS NULL
      AND generation_task_id IS NULL AND generation_attempt_id IN (
        SELECT attempt FROM mm_queue WHERE expires<=unixepoch()
      )
  `).run();
  await db.prepare('UPDATE orders SET video_url=NULL WHERE video_url_until<=unixepoch() AND video_url IS NOT NULL').run();
  if (!env.MIXMEDIA_API_KEY) return;
  const checks = await db.prepare(`
    UPDATE mm_tasks SET next_check=unixepoch()+CASE WHEN failed_at IS NULL THEN 45 ELSE 900 END WHERE task IN (
      SELECT t.task FROM mm_tasks t JOIN orders o ON o.id=t.order_id AND o.generation_task_id=t.task
      WHERE o.payment_provider='robokassa' AND t.next_check<=unixepoch()
        AND (o.status='generating' OR (o.status='failed' AND t.refund_verified IS NULL
          AND t.failed_at BETWEEN unixepoch()-86400 AND unixepoch()-300))
      ORDER BY (o.status='generating') DESC,t.next_check,t.rowid LIMIT 20
    ) RETURNING task,order_id
  `).all();
  for (let i=0;i<checks.results.length;i+=4) {
    await Promise.allSettled(checks.results.slice(i,i+4).map(t =>
      checkTask(env,t.order_id,{generation_task_id:t.task},'*')));
  }
  if (!generationEnabled(env)) return;
  const jobs = await db.prepare(`
    SELECT attempt FROM mm_queue WHERE lease<=unixepoch() AND due<=unixepoch()
    ORDER BY due,rowid LIMIT 6
  `).all();
  for (const job of jobs.results) await dispatchJob(env,job.attempt,'*');
}

export default {
  async scheduled(event, env) {
    try { await purgeSupport(env); } catch { console.warn("Support cleanup unavailable"); }
    try {
      if (env.MIXMEDIA_MONITOR_ENABLED === "true") await pollBudget(env);
    } finally {
      try { await drain(env); } finally {
        try { await pollMonitor(env, event.scheduledTime); } catch { console.warn("Operator monitor unavailable"); }
      }
    }
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": getOrigin(request, env),
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization"
        }
      });
    }

    try {
      if (path === monitorCallbackPath) return await monitorCallback(request,env);
      if (path === callbackPath) return await callback(request,env);
      if (path === "/api/health") return json({ status: "ok", service: "TrendVideo AI" }, 200, getOrigin(request, env));
      if (path === "/api/checkout-config") return await checkoutConfig(request, env);
      if (path === "/api/create-order") return await createOrder(request, env);
      if (path === "/api/order-photo-key") return await orderPhotoKey(request, env);
      if (path === "/api/sound-source") return await soundSource(request,env);
      if (path === "/api/order") return await getOrder(request, env);
      if (path === "/api/test-order") return await createTestOrder(request, env);
      if (path === "/api/validate-generation") return await validateGeneration(request, env);
      if (path === "/api/robokassa-result") return await robokassaResult(request, env);
      if (path === "/api/start-generation") {
        // Keep the in-flight response and task linkage alive on disconnect.
        // The persisted queue also survives expiry of the waitUntil window.
        const running = startGeneration(request, env);
        ctx.waitUntil(running.then(() => {}, () => {}));
        return await running;
      }
      if (path === "/api/generation-status") return await generationStatus(request, env);
      if (path === "/api/support") return await sendSupportMessage(request, env);

      return env.ASSETS.fetch(request);
    } catch {
      return json({ error: "Внутренняя ошибка сервера" }, 500, getOrigin(request, env));
    }
  }
};
