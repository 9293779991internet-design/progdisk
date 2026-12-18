const DEFAULT_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite"
];

const FALLBACK_STATUSES = new Set([404, 429, 500, 502, 503, 504]);
const REQUEST_TIMEOUT_MS = 20000;

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&")
    .replaceAll("<", "<")
    .replaceAll(">", ">")
    .replaceAll('"', """)
    .replaceAll("'", "'");
}

function getCandidateModels() {
  const envModel = (process.env.GEMINI_MODEL || "").trim();
  const list = [];

  if (envModel && envModel.toLowerCase() !== "auto") {
    for (const raw of envModel.split(",")) {
      const clean = raw.trim();
      if (clean && !list.includes(clean)) {
        list.push(clean);
      }
    }
  }

  for (const model of DEFAULT_MODELS) {
    if (!list.includes(model)) {
      list.push(model);
    }
  }

  return list;
}

function extractReplyText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((part) => typeof part?.text === "string" && !part?.thought)
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function appendModelSignature(data, model) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;

  data._proxyModel = model;

  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return data;

  const label = `\n\n[Модель: ${model}]`;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (typeof part?.text === "string" && !part?.thought) {
      if (!part.text.includes("[Модель:")) {
        part.text += label;
      }
      return data;
    }
  }

  parts.push({ text: `[Модель: ${model}]` });
  return data;
}

function normalizeContents(contents) {
  return contents.map((item) => {
    if (Array.isArray(item?.parts)) {
      return {
        role: item.role === "assistant" ? "model" : (item.role || "user"),
        parts: item.parts
      };
    }

    const parts = [];
    if (item?.content) {
      parts.push({ text: String(item.content) });
    }

    if (typeof item?.imageDataUrl === "string") {
      const match = item.imageDataUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        parts.push({
          inlineData: {
            mimeType: match[1],
            data: match[2]
          }
        });
      }
    }

    return {
      role: item?.role === "assistant" ? "model" : (item?.role || "user"),
      parts
    };
  });
}

function getAllowedOrigin(req) {
  const allowed = (process.env.ALLOWED_ORIGIN || "*").trim();
  if (allowed === "*") return "*";

  const origin = req.headers?.origin || "";
  const list = allowed.split(",").map((s) => s.trim()).filter(Boolean);
  return list.includes(origin) ? origin : list[0] || "*";
}

function renderHtml(models) {
  const safeChain = escapeHtml(models.join(" → "));

  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Progdisk Gemini Proxy</title>
  <style>
    body {
      margin: 0;
      padding: 24px;
      background: #0d1117;
      color: #e6edf3;
      font-family: system-ui, -apple-system, sans-serif;
    }
    .box {
      max-width: 720px;
      margin: 0 auto;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 10px;
      padding: 20px;
    }
    h1 { margin: 0 0 8px; font-size: 20px; color: #38bdf8; }
    p { margin: 0 0 14px; color: #8b949e; font-size: 14px; }
    .meta {
      margin-bottom: 14px;
      padding: 8px 12px;
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 8px;
      font-size: 12px;
      color: #9cdcfe;
      word-break: break-word;
    }
    textarea {
      width: 100%;
      min-height: 90px;
      box-sizing: border-box;
      background: #0d1117;
      color: #e6edf3;
      border: 1px solid #30363d;
      border-radius: 8px;
      padding: 10px;
      font-family: inherit;
      margin-bottom: 12px;
    }
    button {
      background: #238636;
      color: #fff;
      border: 0;
      border-radius: 8px;
      padding: 10px 16px;
      cursor: pointer;
      font-weight: 600;
    }
    button:hover { background: #2ea043; }
    pre {
      margin-top: 16px;
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 8px;
      padding: 12px;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 13px;
    }
  </style>
</head>
<body>
  <div class="box">
    <h1>Progdisk Gemini Proxy</h1>
    <p>Прокси запущен. Автовыбор модели с резервным переключением и подписью модели в ответе.</p>
    <div class="meta">Приоритет моделей: <code>${safeChain}</code></div>
    <textarea id="prompt" placeholder="Введите тестовый запрос..."></textarea>
    <button id="send" type="button">Отправить запрос</button>
    <pre id="out">Ожидание запроса...</pre>
  </div>
  <script>
    const btn = document.getElementById("send");
    const out = document.getElementById("out");
    const promptEl = document.getElementById("prompt");

    btn.addEventListener("click", async () => {
      const text = promptEl.value.trim() || "Привет! Проверка связи.";
      out.textContent = "Запрос отправляется...";
      try {
        const r = await fetch("/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text }] }]
          })
        });
        const data = await r.json();
        const parts = data?.candidates?.[0]?.content?.parts || [];
        const reply = parts
          .filter((p) => typeof p?.text === "string" && !p?.thought)
          .map((p) => p.text)
          .join("\\n");
        out.textContent = reply || JSON.stringify(data, null, 2);
      } catch (err) {
        out.textContent = "Ошибка: " + err.message;
      }
    });
  </script>
</body>
</html>`;
}

export default async function handler(req, res) {
  const origin = getAllowedOrigin(req);
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (origin !== "*") {
    res.setHeader("Vary", "Origin");
  }

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method === "GET") {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(200).send(renderHtml(getCandidateModels()));
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "GEMINI_API_KEY is not set in environment variables" });
    }

    let body = req.body;
    if (typeof body === "string") {
      try {
        body = body ? JSON.parse(body) : {};
      } catch {
        return res.status(400).json({ error: "Invalid JSON in request body" });
      }
    } else if (!body || typeof body !== "object") {
      body = {};
    }

    if (!Array.isArray(body.contents) || body.contents.length === 0) {
      return res.status(400).json({ error: "Field 'contents' must be a non-empty array" });
    }

    const upstreamBody = {
      contents: normalizeContents(body.contents),
      systemInstruction: body.systemInstruction || {
        parts: [{ text: "Ты вежливый ИИ-помощник на сайте. Отвечай кратко и по делу на русском языке." }]
      }
    };

    if (body.generationConfig && typeof body.generationConfig === "object") {
      upstreamBody.generationConfig = body.generationConfig;
    }
    if (Array.isArray(body.safetySettings)) {
      upstreamBody.safetySettings = body.safetySettings;
    }
    if (Array.isArray(body.tools)) {
      upstreamBody.tools = body.tools;
    }

    const payload = JSON.stringify(upstreamBody);
    const candidates = getCandidateModels();

    let lastStatus = 500;
    let lastData = { error: "No models available" };

    for (const model of candidates) {
      let response;
      try {
        response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey
            },
            body: payload,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
          }
        );
      } catch (err) {
        lastStatus = err?.name === "TimeoutError" ? 504 : 502;
        lastData = { error: err?.message || "Upstream request failed", model };
        continue;
      }

      let data;
      try {
        data = await response.json();
      } catch {
        data = { error: "Invalid JSON response from Gemini API", model };
      }

      if (response.ok) {
        appendModelSignature(data, model);
        data._replyText = extractReplyText(data);
        return res.status(response.status).json(data);
      }

      lastStatus = response.status;
      lastData = data;

      if (!FALLBACK_STATUSES.has(response.status)) {
        break;
      }
    }

    return res.status(lastStatus).json(lastData);
  } catch (e) {
    return res.status(500).json({ error: e?.message || "Internal Server Error" });
  }
}
