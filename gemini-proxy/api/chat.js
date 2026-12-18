const DEFAULT_MODELS = [
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.1-Pro-Preview",
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash"
];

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

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "GEMINI_API_KEY is not set in Vercel Environment Variables" });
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

    const payload = JSON.stringify({
      contents: formattedContents,
      systemInstruction: {
        parts: [{ text: "Ты вежливый ИИ-помощник на сайте. Отвечай кратко и по делу на русском языке." }]
      }
    });

    const candidates = getCandidateModels();
    let lastStatus = 500;
    let lastData = { error: "No models available" };

    for (const model of candidates) {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload
        }
      );

      let data;
      try {
        data = await r.json();
      } catch {
        data = { error: "Invalid JSON response from Gemini API" };
      }

      if (r.ok) {
        appendModelSignature(data, model);
        return res.status(r.status).json(data);
      }

      lastStatus = r.status;
      lastData = data;

      const shouldFallback = [404, 429, 500, 502, 503, 504].includes(r.status);
      if (!shouldFallback) {
        break;
      }
    }

    return res.status(lastStatus).json(lastData);
  } catch (e) {
    return res.status(500).json({ error: e.message || "Internal Server Error" });
  }
};
