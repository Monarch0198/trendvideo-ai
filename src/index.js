const MAX_IMAGE_DATA_LENGTH = 5000000;
const ALLOWED_DURATIONS = new Set([5, 8, 10, 12]);
const ALLOWED_RESOLUTIONS = new Set(["480p", "720p"]);
const PRICES = {
  standard: {
    "5-480p": 39,
    "5-720p": 59,
    "8-480p": 59,
    "8-720p": 79,
    "10-480p": 69,
    "10-720p": 89,
    "12-480p": 89,
    "12-720p": 99
  },
  custom: {
    "5-480p": 39,
    "5-720p": 59,
    "8-480p": 59,
    "8-720p": 79,
    "10-480p": 69,
    "10-720p": 89,
    "12-480p": 89,
    "12-720p": 99
  },
  animate: {
    "5-480p": 19,
    "5-720p": 29,
    "8-480p": 29,
    "8-720p": 39,
    "10-480p": 39,
    "10-720p": 49,
    "12-480p": 49,
    "12-720p": 59
  }
};
function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" }
  });
}

function errorMessage(data) {
  return data?.detail || data?.message || data?.error || "Ошибка сервиса генерации";
}
async function createOrder(request, env) {
  const origin = request.headers.get("Origin");
  if (origin !== "https://trendvideo-ai.trendvideo-ai.workers.dev") {
    return json({ error: "Запрос с этого сайта запрещён." }, 403);
  }

  if (request.method !== "POST") {
    return json({ error: "Метод не поддерживается." }, 405);
  }

  if (!env.DB) {
    return json({ error: "База данных не подключена." }, 503);
  }

  let body;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Некорректный JSON." }, 400);
  }

  const email = typeof body.email === "string"
    ? body.email.trim().toLowerCase()
    : "";

  if (
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    return json({ error: "Укажите корректный email." }, 400);
  }

  const mode = body.mode;
  const duration = Number(body.duration);
  const resolution = body.resolution;

  if (!Object.hasOwn(PRICES, mode)) {
    return json({ error: "Неизвестный режим видео." }, 400);
  }

  if (!ALLOWED_DURATIONS.has(duration)) {
    return json({ error: "Недопустимая длительность." }, 400);
  }

  if (!ALLOWED_RESOLUTIONS.has(resolution)) {
    return json({ error: "Недопустимое качество." }, 400);
  }

  const priceRubles = PRICES[mode][`${duration}-${resolution}`];

  if (!priceRubles) {
    return json({ error: "Не удалось рассчитать стоимость." }, 400);
  }

  const prompt = typeof body.prompt === "string"
    ? body.prompt.trim()
    : "";

  if (prompt.length > 5000) {
    return json({ error: "Описание слишком длинное." }, 400);
  }

  const orderId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const accessToken = crypto.randomUUID() + crypto.randomUUID();

  const tokenHashBuffer = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(accessToken)
  );

  const tokenHash = Array.from(new Uint8Array(tokenHashBuffer))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");

  const amountKopecks = priceRubles * 100;

  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO users (id) VALUES (?)"
      ).bind(userId),

      env.DB.prepare(`
        INSERT INTO orders (
          id,
          user_id,
          amount_kopecks,
          status,
          email,
          video_mode,
          duration,
          resolution,
          prompt
        )
        VALUES (?, ?, ?, 'created', ?, ?, ?, ?, ?)
      `).bind(
        orderId,
        userId,
        amountKopecks,
        email,
        mode,
        duration,
        resolution,
        prompt
      ),

      env.DB.prepare(`
        INSERT INTO order_access_tokens (
          id,
          order_id,
          token_hash,
          expires_at
        )
        VALUES (?, ?, ?, unixepoch() + 2592000)
      `).bind(
        crypto.randomUUID(),
        orderId,
        tokenHash
      )
    ]);

    return json({
      orderId,
      accessToken,
      amountKopecks,
      amountRubles: priceRubles,
      status: "created"
    }, 201);

  } catch {
    return json({
      error: "Не удалось создать заказ. Попробуйте позже."
    }, 500);
  }
}

async function getOrder(request, env) {
  if (request.method !== "GET") {
    return json({ error: "Метод не поддерживается." }, 405);
  }

  const url = new URL(request.url);
  const orderId = url.searchParams.get("id");
  const token = url.searchParams.get("token");

  if (!orderId || !token || token.length > 200) {
    return json({ error: "Ссылка на заказ недействительна." }, 400);
  }

  try {
    const tokenHash = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(token)
    );

    const hash = Array.from(new Uint8Array(tokenHash))
      .map(byte => byte.toString(16).padStart(2, "0"))
      .join("");

    const access = await env.DB.prepare(`
      SELECT id
      FROM order_access_tokens
      WHERE order_id = ?
        AND token_hash = ?
        AND expires_at > unixepoch()
      LIMIT 1
    `).bind(orderId, hash).first();

    if (!access) {
      return json({ error: "Ссылка недействительна или истекла." }, 403);
    }

    const order = await env.DB.prepare(`
      SELECT id, amount_kopecks, status, video_mode,
             duration, resolution, created_at, updated_at
      FROM orders
      WHERE id = ?
      LIMIT 1
    `).bind(orderId).first();

    if (!order) {
      return json({ error: "Заказ не найден." }, 404);
    }

    return json({ order });
  } catch {
    return json({ error: "Не удалось загрузить заказ." }, 500);
  }
}
async function sendSupportMessage(request, env) {
  if (request.method !== "POST") {
    return json({ error: "Метод не поддерживается." }, 405);
  }

  if (
    request.headers.get("Origin") !==
    "https://trendvideo-ai.trendvideo-ai.workers.dev"
  ) {
    return json({ error: "Запрос с этого сайта запрещён." }, 403);
  }

  if (!env.RESEND_API_KEY) {
    return json({ error: "Отправка писем не настроена." }, 503);
  }

  let body;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Некорректный запрос." }, 400);
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const email = typeof body.email === "string"
    ? body.email.trim()
    : "";
  const order = typeof body.order === "string"
    ? body.order.trim()
    : "";
  const message = typeof body.message === "string"
    ? body.message.trim()
    : "";

  if (!name || name.length > 80) {
    return json({ error: "Проверьте имя." }, 400);
  }

  if (
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    return json({ error: "Укажите корректную почту." }, 400);
  }

  if (order.length > 100) {
    return json({ error: "Номер заказа слишком длинный." }, 400);
  }

  if (!message || message.length > 3000) {
    return json({ error: "Проверьте текст сообщения." }, 400);
  }

  const text = [
    "Новое обращение в поддержку TrendVideo AI",
    "",
    `Имя: ${name}`,
    `Почта для ответа: ${email}`,
    `Номер заказа: ${order || "Не указан"}`,
    "",
    "Сообщение:",
    message
  ].join("\n");

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: "TrendVideo AI <onboarding@resend.dev>",
        to: ["trendvideo.support@gmail.com"],
        reply_to: email,
        subject: "Новое обращение в поддержку",
        text
      })
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      return json({
        error: "Не удалось отправить письмо. Попробуйте позже."
      }, 502);
    }

    return json({ ok: true });

  } catch {
    return json({
      error: "Ошибка отправки письма."
    }, 502);
  }
}
async function moderateContent(env, prompt, imageDataList) {
  const input = [
    { type: "text", text: prompt }
  ];

  for (const imageData of imageDataList) {
    input.push({
      type: "image_url",
      image_url: { url: imageData }
    });
  }

  const response = await fetch(
    "https://api.openai.com/v1/moderations",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: "omni-moderation-latest",
        input
      })
    }
  );

  if (!response.ok) {
    throw new Error("Не удалось проверить содержимое.");
  }

  const data = await response.json();

  if (!data.results || !data.results[0]) {
    throw new Error("Нет результата проверки.");
  }

  return data.results[0].flagged === true;
}
async function handleRequest(request, env, path) {
  if (request.method !== "POST") {
    return json({ error: "Метод не поддерживается" }, 405);
  }

  const origin = request.headers.get("Origin");
  if (origin && origin !== "https://trendvideo-ai.trendvideo-ai.workers.dev") {
    return json({ error: "Запрос запрещён" }, 403);
  }

  if (!env.MIXMEDIA_API_KEY || !env.TRENDVIDEO_ACCESS_CODE) {
    return json({ error: "Не настроены секреты сервера" }, 500);
  }

  try {
    const body = await request.json();

    if (body.accessCode !== env.TRENDVIDEO_ACCESS_CODE) {
      return json({ error: "Неверный код доступа" }, 403);
    }

    const headers = {
      Authorization: `Bearer ${env.MIXMEDIA_API_KEY}`
    };

    if (path === "/api/start-generation") {
      const { prompt, duration, resolution } = body;
      const mode = body.mode || "standard";
     let imageDataList;
     if (mode === "custom") {
        if (
          !Array.isArray(body.imageDataList) ||
          body.imageDataList.length < 1 ||
          body.imageDataList.length > 2
        ) {
          return json({
            error: "Для своей идеи загрузите одну или две фотографии"
          }, 400);
        }

        imageDataList = body.imageDataList;

      } else if (
        mode === "standard" ||
        mode === "animate" ||
        mode === "romance" ||
        mode === "royal"
      ) {
        if (typeof body.imageData !== "string") {
          return json({
            error: "Необходимо загрузить первую фотографию"
          }, 400);
        }

        imageDataList = [body.imageData];

        if (body.secondImageData) {
          imageDataList.push(body.secondImageData);
        }

        if (imageDataList.length > 2) {
          return json({
            error: "Можно загрузить не более двух фотографий"
          }, 400);
        }

      } else {
        return json({ error: "Неизвестный режим видео" }, 400);
      }

      if (
        imageDataList.some(imageData =>
          typeof imageData !== "string" ||
          imageData.length > MAX_IMAGE_DATA_LENGTH
        )
      ) {

        return json({
          error: "Одна из фотографий слишком большая"
        }, 400);
      }

      if (
        imageDataList.some(imageData =>
          !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(imageData)
        )
      ) {
        return json({
          error: "Неподдерживаемый формат фотографии"
        }, 400);
      }

      if (typeof prompt !== "string" || !prompt.trim()) {
        return json({ error: "Не указан текст задания" }, 400);
      }

      if (prompt.trim().length > 5000) {
        return json({ error: "Описание слишком длинное" }, 400);
      }

      if (!ALLOWED_DURATIONS.has(Number(duration))) {
        return json({ error: "Недопустимая длительность видео" }, 400);
      }

      if (!ALLOWED_RESOLUTIONS.has(resolution)) {
        return json({ error: "Недопустимое разрешение" }, 400);
      }

      if (!env.OPENAI_API_KEY) {
        return json({
          error: "Не настроена проверка безопасности"
        }, 500);
      }

      const flagged = await moderateContent(
        env,
        prompt.trim(),
        imageDataList
      );

      if (flagged) {
        return json({
          error: "Фото или описание не прошли проверку безопасности"
        }, 400);
      }

      const uploadedUrls = [];

      for (const imageData of imageDataList) {
        const match = imageData.match(
          /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/
        );

        const mimeType = match[1];
        const base64 = match[2];

        let bytes;

        try {
          const binary = atob(base64);
          bytes = new Uint8Array(binary.length);

          for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
          }
        } catch {
          return json({
            error: "Не удалось прочитать фотографию"
          }, 400);
        }

        const extension = mimeType === "image/png"
          ? "png"
          : mimeType === "image/webp"
            ? "webp"
            : "jpg";

        const form = new FormData();

        form.append(
          "file",
          new Blob([bytes], { type: mimeType }),
          `photo.${extension}`
        );

        const uploadResponse = await fetch(
          "https://mixmedia.tech/api/v1/files/upload",
          {
            method: "POST",
            headers,
            body: form
          }
        );

        const uploadData = await uploadResponse.json();

        if (!uploadResponse.ok || !uploadData.data?.url) {
          return json({
            error: uploadData.msg ||
              "Не удалось загрузить фотографию в MixMedia"
          }, uploadResponse.status || 502);
        }

        uploadedUrls.push(uploadData.data.url);
      }

      const useMultiReferenceModel =
        mode === "custom" || imageDataList.length > 1;

      const model = useMultiReferenceModel
        ? "seedance-2.0-fast"
        : "seedance-1.0-pro-fast";
            const input = {
        prompt: prompt.trim(),
        resolution,
        duration: String(duration),
        aspect_ratio: "9:16"
      };
      const input = {
        prompt: prompt.trim(),
        resolution,
        duration: String(duration),
        aspect_ratio: "9:16"
      };

      if (useMultiReferenceModel) {
        input.image_urls = uploadedUrls;
      } else {
        input.first_frame_url = uploadedUrls[0];
        input.camera_fixed = false;
      }
   const taskResponse = await fetch(
        "https://mixmedia.tech/api/v1/jobs/createTask",
        {
          method: "POST",
          headers: {
            ...headers,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            model,
            input
          })
        }
      );

      const taskData = await taskResponse.json();
      const taskId = taskData.data?.taskId;

      if (!taskResponse.ok || !taskId) {
        return json({
          error: taskData.msg ||
            "MixMedia не смог создать задачу"
        }, taskResponse.status || 502);
      }

      return json({
        requestId: taskId,
        status: "IN_QUEUE"
      });
    }

if (path === "/api/generation-status") {
      const taskId = body.requestId;

      if (
        typeof taskId !== "string" ||
        !/^task_[A-Za-z0-9_-]{5,200}$/.test(taskId)
      ) {
        return json({ error: "Некорректный номер задания" }, 400);
      }

      const statusResponse = await fetch(
        `https://mixmedia.tech/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`,
        { headers }
      );

      const statusData = await statusResponse.json();
      const task = statusData.data;

      if (!statusResponse.ok || !task) {
        return json({
          error: statusData.msg || "Не удалось проверить статус задания"
        }, statusResponse.status || 502);
      }

      if (task.state === "fail") {
        return json({
          status: "FAILED",
          error: task.failMsg || "Генерация не удалась"
        });
      }

      if (task.state === "success") {
        let result = task.resultJson;

        if (typeof result === "string") {
          try {
            result = JSON.parse(result);
          } catch {
            result = {};
          }
        }

        const videoUrl =
          result?.videos?.[0]?.url ||
          result?.resultUrls?.[0];

        if (!videoUrl) {
          return json({
            status: "FAILED",
            error: "MixMedia завершил задачу, но не вернул ссылку на видео"
          });
        }

        return json({
          status: "COMPLETED",
          videoUrl
        });
      }

      return json({
        status: task.state === "waiting" || task.state === "queuing"
          ? "IN_QUEUE"
          : "IN_PROGRESS"
      });
    }

    return json({ error: "Неизвестный запрос" }, 404);

  } catch (error) {
    return json({
      error: error?.message || "Внутренняя ошибка сервера"
    }, 500);
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/health") {
      if (!env.DB) {
        return json({ ok: false, error: "База данных не подключена" }, 503);
      }

      try {
        await env.DB.prepare("SELECT 1").first();
        return json({ ok: true });
      } catch {
        return json({ ok: false, error: "Ошибка базы данных" }, 503);
      }
    }

    if (path === "/api/support") {
      return sendSupportMessage(request, env);
    }

    if (path === "/api/order") {
      return getOrder(request, env);
    }

    if (path === "/api/create-order") {
      return createOrder(request, env);
    }

    if (
      path === "/api/start-generation" ||
      path === "/api/generation-status"
    ) {
      return handleRequest(request, env, path);
    }

    return env.ASSETS.fetch(request);
  }
};
