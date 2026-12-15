import { createHash, randomInt, timingSafeEqual } from "node:crypto";

const MAX_IMAGE_DATA_LENGTH = 5_000_000;
const ALLOWED_DURATIONS = new Set([5, 8, 10, 12]);
const ALLOWED_RESOLUTIONS = new Set(["480p", "720p"]);

const PRICES = {
  standard: {
    "5-480p": 39, "5-720p": 59,
    "8-480p": 59, "8-720p": 79,
    "10-480p": 69, "10-720p": 89,
    "12-480p": 89, "12-720p": 99
  },
  custom: {
    "5-480p": 39, "5-720p": 59,
    "8-480p": 59, "8-720p": 79,
    "10-480p": 69, "10-720p": 89,
    "12-480p": 89, "12-720p": 99
  },
  animate: {
    "5-480p": 19, "5-720p": 29,
    "8-480p": 29, "8-720p": 39,
    "10-480p": 39, "10-720p": 49,
    "12-480p": 49, "12-720p": 59
  }
};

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
      "Access-Control-Allow-Headers": "Content-Type"
    }
  });
}

function plain(text, status = 200) {
  return new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" }
  });
}

function getOrigin(request) {
  const origin = request.headers.get("Origin") || "";
  return SITE_ORIGINS.has(origin) ? origin : "https://trendvideo-ai.ru";
}

function validOrigin(request) {
  const origin = request.headers.get("Origin");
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


async function createOrder(request, env) {
  const origin = getOrigin(request);

  if (!validOrigin(request)) {
    return json({ error: "Недопустимый источник запроса" }, 403, origin);
  }

  if (request.method !== "POST") {
    return json({ error: "Метод не поддерживается" }, 405, origin);
  }

  if (!env.DB) {
    return json({ error: "База данных не подключена" }, 500, origin);
  }

  const login = env.ROBOKASSA_MERCHANT_LOGIN;
  const password1 = env.ROBOKASSA_TEST_PASSWORD_1;
  const password2 = env.ROBOKASSA_TEST_PASSWORD_2;

  if (!login || !password1 || !password2) {
    return json({
      error: "Тестовая оплата Robokassa не настроена"
    }, 503, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Неверный формат данных" }, 400, origin);
  }

  const email = String(body.email || "").trim().toLowerCase();
  const mode = String(body.mode || "standard");
  const duration = Number(body.duration);
  const resolution = String(body.resolution || "");
  const prompt = String(body.prompt || "").trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json({ error: "Укажите правильный email" }, 400, origin);
  }

  if (!PRICES[mode]) {
    return json({ error: "Неизвестный режим видео" }, 400, origin);
  }

  if (!ALLOWED_DURATIONS.has(duration)) {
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

  const orderId = crypto.randomUUID();
  const accessToken = makeToken();
  const tokenHash = hash(accessToken);
  const amountKopecks = price * 100;

  let invoiceId = randomInt(100000000, 999999999);
  let attempts = 0;

  while (attempts < 5) {
    const exists = await env.DB.prepare(
      "SELECT id FROM orders WHERE provider_payment_id = ?"
    ).bind(String(invoiceId)).first();

    if (!exists) break;

    invoiceId = randomInt(100000000, 999999999);
    attempts++;
  }

  const amount = price.toFixed(2);
  const signature = md5(
    `${login}:${amount}:${invoiceId}:${password1}`
  );
  const description = encodeURIComponent(
    "Тестовый заказ TrendVideo AI " + invoiceId
  );

  const paymentUrl =
    "https://auth.robokassa.ru/Merchant/Index.aspx" +
    `?MerchantLogin=${encodeURIComponent(login)}` +
    `&OutSum=${amount}` +
    `&InvId=${invoiceId}` +
    `&Description=${description}` +
    `&SignatureValue=${signature}` +
    `&Email=${encodeURIComponent(email)}` +
    "&IsTest=1" +
    "&Culture=ru";

  try {
  await env.DB.prepare(`
  INSERT INTO users (id, email, created_at)
  VALUES (?, ?, datetime('now'))
  ON CONFLICT DO NOTHING
`).bind(crypto.randomUUID(), email).run();

const userResult = await env.DB.prepare(
  "SELECT id FROM users WHERE email = ?"
).bind(email).first();

if (!userResult || !userResult.id) {
  throw new Error('Не удалось найти или создать пользователя');
}

const userId = userResult.id;

await env.DB.batch([
  env.DB.prepare(`
    INSERT INTO orders
    (id, user_id, amount_kopecks, status, created_at, updated_at,
     email, video_mode, duration, resolution, prompt,
     payment_provider, provider_payment_id)
    VALUES (?, ?, ?, 'created', datetime('now'), datetime('now'),
            ?, ?, ?, ?, ?, 'robokassa_test', ?)
  `).bind(
    orderId,
    userId,
    amountKopecks,
    email,
    mode,
    duration,
    resolution,
    prompt,
    String(invoiceId)
  ),

  env.DB.prepare(`
    INSERT INTO order_access_tokens
    (id, order_id, token_hash, expires_at, created_at)
    VALUES (?, ?, ?, datetime('now', '+30 days'), datetime('now'))
  `).bind(
    crypto.randomUUID(),
    orderId,
    tokenHash
  )
]);
      } catch (error) {
    return json({
      error: "Не удалось создать заказ",
      details: String(error)
    }, 500, origin);
  }

  return json({
    orderId,
    accessToken,
    amountRubles: price,
    amountKopecks,
    paymentUrl,
    status: "created",
    test: true
  }, 200, origin);
}

async function createTestOrder(request, env) {
  const origin = getOrigin(request);

  if (!validOrigin(request)) {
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

  if (!PRICES[mode] ||
      !ALLOWED_DURATIONS.has(duration) ||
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
  const origin = getOrigin(request);

  if (!validOrigin(request)) {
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

  if (!PRICES[mode]) {
    return json({ error: "Неизвестный режим видео" }, 400, origin);
  }

  if (!ALLOWED_DURATIONS.has(duration)) {
    return json({ error: "Неверная длительность" }, 400, origin);
  }

  if (!ALLOWED_RESOLUTIONS.has(resolution)) {
    return json({ error: "Неверное качество" }, 400, origin);
  }

  if (!prompt || prompt.length > 5000) {
    return json({ error: "Проверьте описание видео" }, 400, origin);
  }

  if (images.length < 1 || images.length > 2) {
    return json({ error: "Нужно от одной до двух фотографий" }, 400, origin);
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

async function getOrder(request, env) {
  const origin = getOrigin(request);
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  const token = url.searchParams.get("token");

  if (!id || !token) return json({ error: "Не указан заказ или ключ доступа" }, 400, origin);

  const access = await env.DB.prepare(`
    SELECT order_id FROM order_access_tokens
    WHERE order_id = ? AND token_hash = ?
      AND expires_at > datetime('now')
  `).bind(id, hash(token)).first();

  if (!access) return json({ error: "Заказ не найден или срок доступа истёк" }, 403, origin);

  const order = await env.DB.prepare(`
    SELECT id, amount_kopecks, status, video_mode, duration,
           resolution, generation_task_id
    FROM orders WHERE id = ?
  `).bind(id).first();

  if (!order) return json({ error: "Заказ не найден" }, 404, origin);

  return json({
    orderId: order.id,
    amountKopecks: order.amount_kopecks,
    amountRubles: order.amount_kopecks / 100,
    status: order.status,
    mode: order.video_mode,
    duration: order.duration,
    resolution: order.resolution,
    requestId: order.generation_task_id
  }, 200, origin);
}

async function robokassaResult(request, env) {
  if (request.method !== "POST") {
    return plain("Method Not Allowed", 405);
  }

  if (!env.DB) {
    return plain("Database unavailable", 503);
  }

  const form = await request.formData();

  const outSum = String(form.get("OutSum") || "");
  const invoiceId = String(form.get("InvId") || "");
  const signature = String(form.get("SignatureValue") || "");

  if (!outSum || !invoiceId || !signature) {
    return plain("Bad request", 400);
  }

  const order = await env.DB.prepare(`
    SELECT id, amount_kopecks, status, payment_provider
    FROM orders
    WHERE provider_payment_id = ?
  `).bind(invoiceId).first();

  if (!order) {
    return plain("Order not found", 404);
  }

  const isTest = order.payment_provider === "robokassa_test";

  const password2 = isTest
    ? env.ROBOKASSA_TEST_PASSWORD_2
    : env.ROBOKASSA_PASSWORD_2;

  if (!password2) {
    return plain("Payment password not configured", 503);
  }

  const expected = md5(`${outSum}:${invoiceId}:${password2}`);

  if (!safeEqual(signature, expected)) {
    return plain("Bad signature", 403);
  }

  const paidKopecks = Math.round(Number(outSum) * 100);

  if (
    !Number.isFinite(paidKopecks) ||
    paidKopecks !== order.amount_kopecks
  ) {
    return plain("Wrong amount", 400);
  }

  const eventId = `robokassa-${invoiceId}`;

  try {
    await env.DB.prepare(`
      INSERT OR IGNORE INTO payment_events
      (id, provider, provider_event_id, status, created_at)
      VALUES (?, 'robokassa', ?, 'paid', datetime('now'))
    `).bind(crypto.randomUUID(), eventId).run();

    await env.DB.prepare(`
      UPDATE orders
      SET status = CASE
        WHEN status = 'created' THEN 'paid'
        ELSE status
      END,
      updated_at = datetime('now')
      WHERE id = ?
    `).bind(order.id).run();
  } catch {
    return plain("Database error", 500);
  }

  return plain(`OK${invoiceId}`);
}

async function startGeneration(request, env) {
  const origin = getOrigin(request);

  if (!validOrigin(request)) {
    return json({ error: "Недопустимый источник запроса" }, 403, origin);
  }

  if (request.method !== "POST") {
    return json({ error: "Метод не поддерживается" }, 405, origin);
  }

  if (!env.MIXMEDIA_API_KEY) {
    return json({ error: "Сервис генерации не настроен" }, 503, origin);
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

  const orderId = String(body.orderId || "");
  const accessToken = String(body.accessToken || "");

  if (!orderId || !accessToken) {
    return json({ error: "Нет данных заказа" }, 400, origin);
  }

  const access = await env.DB.prepare(`
    SELECT order_id FROM order_access_tokens
    WHERE order_id = ? AND token_hash = ?
      AND expires_at > datetime('now')
  `).bind(orderId, hash(accessToken)).first();

  if (!access) {
    return json({ error: "Нет доступа к заказу" }, 403, origin);
  }

  const order = await env.DB.prepare(`
    SELECT * FROM orders WHERE id = ?
  `).bind(orderId).first();

  if (!order) {
    return json({ error: "Заказ не найден" }, 404, origin);
  }
 if (
  order.payment_provider === "test" ||
  order.payment_provider === "robokassa_test"
) {
    return json({
      error: "Тестовые заказы не запускают платную генерацию"
    }, 403, origin);
  }

  if (order.status === "generating") {
    if (order.generation_task_id) {
      return json({
        requestId: order.generation_task_id,
        status: "IN_PROGRESS"
      }, 200, origin);
    }
    return json({
      error: "Запуск уже выполняется или требует проверки. Повторный запуск заблокирован.",
      status: "START_PENDING"
    }, 409, origin);
  }

  if (order.status !== "paid") {
    return json({
      error: "Сначала необходимо оплатить заказ"
    }, 402, origin);
  }

  const images = Array.isArray(body.images) ? body.images : [];

  if (images.length < 1 || images.length > 2) {
    return json({
      error: "Загрузите одну или две фотографии"
    }, 400, origin);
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

  const prompt = String(body.prompt || order.prompt || "").trim();

  if (!prompt || prompt.length > 5000) {
    return json({
      error: "Не указано описание видео"
    }, 400, origin);
  }

  // Claim the paid order atomically before any external request.
  // Reuse the existing 'generating' status; a null task ID means submission
  // is pending or uncertain. Only this request may initiate a paid task.
  const claim = await env.DB.prepare(`
    UPDATE orders
    SET status = 'generating', updated_at = datetime('now')
    WHERE id = ? AND status = 'paid'
      AND generation_task_id IS NULL
  `).bind(orderId).run();

  if (claim.meta?.changes !== 1) {
    return json({
      error: "Заказ уже обрабатывается. Повторный запуск заблокирован.",
      status: "START_PENDING"
    }, 409, origin);
  }

  let submissionAttempted = false;
  try {
    const uploadHeaders = {
      Authorization: `Bearer ${env.MIXMEDIA_API_KEY}`
    };

    const uploadedImages = [];

    for (const dataUrl of images) {
      const match = dataUrl.match(
        /^data:image\/(jpeg|png|webp);base64,(.+)$/i
      );

      const mime = match[1].toLowerCase();
      const binary = Uint8Array.from(
        atob(match[2]),
        c => c.charCodeAt(0)
      );

      const ext = mime === "jpeg" ? "jpg" : mime;

      const file = new FormData();
      file.append(
        "file",
        new Blob([binary], { type: `image/${mime}` }),
        `photo.${ext}`
      );

      const uploadResponse = await fetch(
        "https://mixmedia.tech/api/v1/files/upload",
        {
          method: "POST",
          headers: uploadHeaders,
          body: file
        }
      );

      const uploadData = await uploadResponse.json().catch(() => ({}));
      const imageUrl = uploadData.data?.url || uploadData.url;

      if (!uploadResponse.ok || !imageUrl) {
        return json({
          error: "Не удалось загрузить фотографию в сервис генерации",
          details: uploadData.msg || ""
        }, 502, origin);
      }

      uploadedImages.push(imageUrl);
    }

    const useSeedance2 =
      order.video_mode === "custom" || uploadedImages.length === 2;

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
    submissionAttempted = true;
    const createResponse = await fetch(
      "https://mixmedia.tech/api/v1/jobs/createTask",
      {
        method: "POST",
        headers: {
          ...uploadHeaders,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ model, input })
      }
    );

    const createData = await createResponse.json().catch(() => ({}));
    const taskId = createData.data?.taskId || createData.taskId;

    if (
      !createResponse.ok ||
      (createData.code && Number(createData.code) !== 200) ||
      !taskId
    ) {
      return json({
        error: "Не удалось подтвердить запуск генерации. Обратитесь в поддержку; повторный запуск заблокирован.",
        status: "START_PENDING"
      }, 502, origin);
    }

    try {
      const saved = await env.DB.prepare(`
        UPDATE orders
        SET generation_task_id = ?, updated_at = datetime('now')
        WHERE id = ? AND status = 'generating'
          AND generation_task_id IS NULL
      `).bind(taskId, orderId).run();
      if (saved.meta?.changes !== 1) {
        throw new Error("Generation task was not saved");
      }
    } catch {
      // Internal identifiers allow support to reconcile the accepted task.
      // Never log the access token, API key, prompt or uploaded images.
      console.error("Generation task requires reconciliation", orderId, taskId);
      return json({
        error: "Задание принято, но не удалось сохранить его статус. Обратитесь в поддержку.",
        status: "START_PENDING"
      }, 503, origin);
    }

    return json({
      requestId: taskId,
      status: "IN_QUEUE"
    }, 200, origin);
  } catch {
    return json({
      error: submissionAttempted
        ? "Статус запуска неизвестен. Обратитесь в поддержку; повторный запуск заблокирован."
        : "Не удалось подготовить фотографии. Попробуйте ещё раз.",
      status: submissionAttempted ? "START_PENDING" : "UPLOAD_FAILED"
    }, 502, origin);
  } finally {
    if (!submissionAttempted) {
      // No createTask call was made, so a retry is safe.
      await env.DB.prepare(`
        UPDATE orders
        SET status = 'paid', updated_at = datetime('now')
        WHERE id = ? AND status = 'generating'
          AND generation_task_id IS NULL
      `).bind(orderId).run();
    }
  }
}


async function generationStatus(request, env) {
  const origin = getOrigin(request);

  if (!validOrigin(request)) {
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

  const orderId = String(body.orderId || "");
  const accessToken = String(body.accessToken || "");

  if (!orderId || !accessToken) {
    return json({ error: "Нет данных заказа" }, 400, origin);
  }

  if (!env.DB || !env.MIXMEDIA_API_KEY) {
    return json({
      error: "Сервис генерации не настроен"
    }, 503, origin);
  }

  const access = await env.DB.prepare(`
    SELECT order_id FROM order_access_tokens
    WHERE order_id = ? AND token_hash = ?
      AND expires_at > datetime('now')
  `).bind(orderId, hash(accessToken)).first();

  if (!access) {
    return json({ error: "Нет доступа к заказу" }, 403, origin);
  }

  const order = await env.DB.prepare(`
    SELECT status, generation_task_id
    FROM orders WHERE id = ?
  `).bind(orderId).first();

  if (order?.status === "generating" && !order.generation_task_id) {
    return json({
      error: "Запуск ещё не подтверждён. Если статус не изменится, обратитесь в поддержку.",
      status: "START_PENDING"
    }, 409, origin);
  }

  if (!order || !order.generation_task_id) {
    return json({
      error: "Генерация ещё не запущена"
    }, 404, origin);
  }

  const response = await fetch(
    `https://mixmedia.tech/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(order.generation_task_id)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${env.MIXMEDIA_API_KEY}`
      }
    }
  );

  const data = await response.json().catch(() => ({}));

  if (!response.ok || (data.code && Number(data.code) !== 200)) {
    return json({
      error: "Не удалось проверить статус генерации",
      details: data.msg || data.error || ""
    }, 502, origin);
  }

  const task = data.data || data;
  const state = String(task.state || task.status || "").toLowerCase();

  if (state === "fail" || state === "failed" || state === "failure") {
    await env.DB.prepare(`
      UPDATE orders
      SET status = 'failed',
          updated_at = datetime('now')
      WHERE id = ?
    `).bind(orderId).run();

    return json({
      status: "FAILED",
      error: task.failMsg || task.error?.message || "Ошибка генерации"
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
      result.videos?.[0]?.url ||
      result.video_url ||
      result.videoUrl ||
      result.resultUrls?.[0] ||
      task.output?.video_url ||
      task.output?.videoUrl ||
      task.videoUrl ||
      task.video_url;

    if (!videoUrl) {
      return json({
        status: "IN_PROGRESS"
      }, 200, origin);
    }

    await env.DB.prepare(`
      UPDATE orders
      SET status = 'completed',
          updated_at = datetime('now')
      WHERE id = ?
    `).bind(orderId).run();

    return json({
      status: "COMPLETED",
      videoUrl
    }, 200, origin);
  }

  return json({
    status: state ? state.toUpperCase() : "IN_PROGRESS"
  }, 200, origin);
}

async function sendSupportMessage(request, env) {
  const origin = getOrigin(request);
  if (!validOrigin(request)) return json({ error: "Недопустимый источник запроса" }, 403, origin);
  if (request.method !== "POST") return json({ error: "Метод не поддерживается" }, 405, origin);
  if (!env.RESEND_API_KEY) return json({ error: "Почта поддержки пока не настроена" }, 503, origin);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Неверный формат данных" }, 400, origin);
  }

  const email = String(body.email || "").trim();
  const message = String(body.message || "").trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !message || message.length > 5000) {
    return json({ error: "Проверьте email и текст сообщения" }, 400, origin);
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: "TrendVideo AI <onboarding@resend.dev>",
      to: ["trendvideo.support@gmail.com"],
      reply_to: email,
      subject: "Сообщение поддержки TrendVideo AI",
      text: message
    })
  });

  if (!response.ok) return json({ error: "Не удалось отправить сообщение" }, 502, origin);
  return json({ success: true }, 200, origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": getOrigin(request),
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    try {
      if (path === "/api/health") return json({ status: "ok", service: "TrendVideo AI" }, 200, getOrigin(request));
      if (path === "/api/create-order" || path === "/api/order") {
        return path === "/api/order"
          ? getOrder(request, env)
          : createOrder(request, env);
      }
      if (path === "/api/test-order") return createTestOrder(request, env);
     if (path === "/api/validate-generation") return validateGeneration(request, env);
      if (path === "/api/robokassa-result") return robokassaResult(request, env);
      if (path === "/api/start-generation") return startGeneration(request, env);
      if (path === "/api/generation-status") return generationStatus(request, env);
      if (path === "/api/support") return sendSupportMessage(request, env);

      return env.ASSETS.fetch(request);
    } catch (error) {
      return json({
        error: "Внутренняя ошибка сервера",
        details: String(error)
      }, 500, getOrigin(request));
    }
  }
};
