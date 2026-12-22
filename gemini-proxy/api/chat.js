const DEFAULT_MODELS = [
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.1-Pro-Preview"
];

const REQUEST_TIMEOUT_MS = 25000;
const STREAM_IDLE_TIMEOUT_MS = 30000;
const RETRYABLE_STATUSES = new Set([404, 408, 425, 429, 500, 502, 503, 504]);
const KEY_ROTATION_STATUSES = new Set([400, 403, 429]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shuffleArray(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function getApiKeys() {
  const rawSources = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEYS
  ].filter(Boolean);

  const keys = [];
  for (const raw of rawSources) {
    for (const part of String(raw).split(/[\s,]+/)) {
      const clean = part.trim().replace(/^["']|["']$/g, "");
      if (clean && !keys.includes(clean)) {
        keys.push(clean);
      }
    }
  }

  return shuffleArray(keys);
}

function getCandidateModels() {
  const model = process.env.GEMINI_MODEL;
  const envModel = (model || "").trim();
  const list = [];

  if (envModel && envModel.toLowerCase() !== "auto") {
    for (const m of envModel.split(",")) {
      const clean = m.trim();
      if (clean && !list.includes(clean)) list.push(clean);
    }
  }

  for (const m of DEFAULT_MODELS) {
    if (!list.includes(m)) list.push(m);
  }

  return list;
}

function appendModelSignature(data, model) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;

  data._proxyModel = model;

  const candidate = data?.candidates?.[0];
  const parts = candidate?.content?.parts;
  if (Array.isArray(parts)) {
    const label = `\n\n[Модель: ${model}]`;
    let appended = false;

    for (let i = parts.length - 1; i >= 0; i--) {
      if (typeof parts[i]?.text === "string") {
        if (!parts[i].text.includes("[Модель:")) {
          parts[i].text += label;
        }
        appended = true;
        break;
      }
    }

    if (!appended) {
      parts.push({ text: `[Модель: ${model}]` });
    }
  }

  return data;
}

function parseBody(req) {
  let body = req.body;
  if (typeof body === "string") {
    return body ? JSON.parse(body) : {};
  }
  if (!body || typeof body !== "object") {
    return {};
  }
  return body;
}

function buildPayload(body) {
  const formattedContents = body.contents.map((item) => {
    if (Array.isArray(item.parts)) return item;

    const parts = [];
    if (item.content) {
      parts.push({ text: String(item.content) });
    }
    if (item.imageDataUrl && typeof item.imageDataUrl === "string") {
      const match = item.imageDataUrl.match(/^data:(.+);base64,(.+)$/);
      if (match) {
        parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
      }
    }
    return {
      role: item.role === "assistant" ? "model" : (item.role || "user"),
      parts
    };
  });

  return JSON.stringify({
    contents: formattedContents,
    systemInstruction: {
      parts: [{ text: "Ты вежливый ИИ-помощник на сайте. Отвечай кратко и по делу на русском языке." }]
    }
  });
}

async function fetchWithTimeout(url, options, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

async function callModelWithRetry(model, apiKey, payload) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  let lastStatus = 504;
  let lastData = { error: "Upstream request failed" };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetchWithTimeout(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload
      });

      let data;
      try {
        data = await r.json();
      } catch {
        data = { error: "Invalid JSON response from Gemini API" };
      }

      if (r.ok) {
        return { ok: true, status: r.status, data };
      }

      lastStatus = r.status;
      lastData = data;

      if (!RETRYABLE_STATUSES.has(r.status)) {
        return { ok: false, status: r.status, data };
      }
    } catch (err) {
      const isAbort = err?.name === "AbortError";
      lastStatus = isAbort ? 504 : 502;
      lastData = {
        error: isAbort ? "Gemini API timeout" : (err?.message || "Upstream fetch failed"),
        model
      };
    }

    if (attempt === 0) {
      await sleep(300 * (attempt + 1));
    }
  }

  return { ok: false, status: lastStatus, data: lastData };
}

function writeSseEvent(res, payload) {
  if (res.writableEnded || res.destroyed) return;
  if (typeof payload === "string") {
    res.write(`data: ${payload}\n\n`);
  } else {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
}

async function readStreamWithIdleTimeout(reader, onChunk, idleTimeoutMs = STREAM_IDLE_TIMEOUT_MS) {
  while (true) {
    let timer;
    const readPromise = reader.read();
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Stream idle timeout")), idleTimeoutMs);
    });

    let result;
    try {
      result = await Promise.race([readPromise, timeoutPromise]);
    } finally {
      clearTimeout(timer);
    }

    if (result.done) break;
    onChunk(result.value);
  }
}

async function handleStream(req, res, apiKeys, payload, candidates) {
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }

  let clientClosed = false;
  req.on("close", () => {
    clientClosed = true;
  });

  let lastStatus = 504;
  let lastError = "No models available";

  for (const model of candidates) {
    if (clientClosed) return;

    let switchModel = false;

    for (const apiKey of apiKeys) {
      if (clientClosed) return;

      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
      let upstream;

      try {
        upstream = await fetchWithTimeout(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload
        });
      } catch (err) {
        lastStatus = err?.name === "AbortError" ? 504 : 502;
        lastError = err?.message || "Upstream stream fetch failed";
        continue;
      }

      if (!upstream.ok || !upstream.body) {
        lastStatus = upstream.status;
        try {
          const errJson = await upstream.json();
          lastError = errJson?.error?.message || errJson?.error || `HTTP ${upstream.status}`;
        } catch {
          lastError = `HTTP ${upstream.status}`;
        }

        if (KEY_ROTATION_STATUSES.has(upstream.status)) {
          continue;
        }
        if (!RETRYABLE_STATUSES.has(upstream.status)) {
          switchModel = true;
          break;
        }
        continue;
      }

      const decoder = new TextDecoder();
      const reader = upstream.body.getReader();
      let buffer = "";
      let receivedAnyText = false;

      try {
        await readStreamWithIdleTimeout(reader, (chunk) => {
          if (clientClosed) return;
          buffer += decoder.decode(chunk, { stream: true });

          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;

            const jsonStr = line.slice(5).trim();
            if (!jsonStr || jsonStr === "[DONE]") continue;

            let parsed;
            try {
              parsed = JSON.parse(jsonStr);
            } catch {
              continue;
            }

            const parts = parsed?.candidates?.[0]?.content?.parts;
            if (!Array.isArray(parts)) continue;

            const text = parts
              .map((p) => (typeof p?.text === "string" ? p.text : ""))
              .join("");

            if (text) {
              receivedAnyText = true;
              writeSseEvent(res, { delta: text, model });
            }
          }
        });

        if (!clientClosed && receivedAnyText) {
          writeSseEvent(res, { model, done: true, signature: `\n\n[Модель: ${model}]` });
          writeSseEvent(res, "[DONE]");
          res.end();
          return;
        }

        lastStatus = 502;
        lastError = `Empty stream from model ${model}`;
      } catch (err) {
        if (clientClosed) return;
        lastStatus = err?.name === "AbortError" ? 504 : 502;
        lastError = err?.message || "Stream interrupted";
        if (receivedAnyText) {
          writeSseEvent(res, { error: lastError, model });
          writeSseEvent(res, "[DONE]");
          res.end();
          return;
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {}
      }
    }

    if (switchModel) {
      continue;
    }
  }

  if (!clientClosed) {
    writeSseEvent(res, { error: lastError, status: lastStatus });
    writeSseEvent(res, "[DONE]");
    res.end();
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  try {
    const apiKeys = getApiKeys();
    if (apiKeys.length === 0) {
      return res.status(500).json({ error: "GEMINI_API_KEY is not set in Vercel Environment Variables" });
    }

    let body;
    try {
      body = parseBody(req);
    } catch {
      return res.status(400).json({ error: "Invalid JSON in request body" });
    }

    if (!Array.isArray(body.contents) || body.contents.length === 0) {
      return res.status(400).json({ error: "Field 'contents' must be a non-empty array" });
    }

    const payload = buildPayload(body);
    const candidates = getCandidateModels();

    const wantsStream =
      body.stream === true ||
      String(req.headers?.accept || "").includes("text/event-stream");

    if (wantsStream) {
      return await handleStream(req, res, apiKeys, payload, candidates);
    }

    let lastStatus = 500;
    let lastData = { error: "No models available" };

    for (const model of candidates) {
      let switchModel = false;

      for (const apiKey of apiKeys) {
        const result = await callModelWithRetry(model, apiKey, payload);

        if (result.ok) {
          appendModelSignature(result.data, model);
          return res.status(result.status).json(result.data);
        }

        lastStatus = result.status;
        lastData = result.data;

        if (KEY_ROTATION_STATUSES.has(result.status)) {
          continue;
        }
        if (!RETRYABLE_STATUSES.has(result.status)) {
          switchModel = true;
          break;
        }
      }

      if (switchModel) {
        continue;
      }
    }

    return res.status(lastStatus).json(lastData);
  } catch (e) {
    if (!res.headersSent) {
      return res.status(500).json({ error: e.message || "Internal Server Error" });
    }
    writeSseEvent(res, { error: e.message || "Internal Server Error" });
    writeSseEvent(res, "[DONE]");
    res.end();
  }
};
