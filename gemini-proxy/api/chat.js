export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      message: "Proxy is running. Use POST with { contents }."
    });
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  try {
    const rawKeys = process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || "";
    const apiKeys = rawKeys
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean);

    if (apiKeys.length === 0) {
      return res.status(500).json({
        error: "GEMINI_API_KEYS is not set in Vercel Environment Variables"
      });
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

    const defaultModels = [
      "gemini-3.5-flash-lite",
      "gemini-2.5-flash-lite",
      "gemini-2.5-flash"
    ];

    const models = body.model
      ? [body.model]
      : process.env.GEMINI_MODELS
        ? process.env.GEMINI_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
        : defaultModels;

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
        parts: [
          {
            text:
              body.systemPrompt ||
              "Ты вежливый ИИ-помощник на сайте. Отвечай кратко и по делу на русском языке."
          }
        ]
      }
    });

    const shuffledKeys = [...apiKeys].sort(() => Math.random() - 0.5);

    let lastData = null;
    let lastStatus = 500;

    for (const model of models) {
      for (const apiKey of shuffledKeys) {
        const apiUrl =
          "https://googleapis.com" +
          encodeURIComponent(model) +
          ":generateContent?key=" +
          encodeURIComponent(apiKey);

        const r = await fetch(apiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload
        });

        const data = await r.json();

        if (r.ok) {
          return res.status(200).json(data);
        }

        lastData = data;
        lastStatus = r.status;

        const errMsg = data?.error?.message?.toLowerCase() || "";
        const isKeyError =
          errMsg.includes("api key") ||
          r.status === 401 ||
          r.status === 403 ||
          r.status === 429;

        const isModelError =
          r.status === 404 ||
          r.status === 503 ||
          errMsg.includes("model");

        if (isModelError) {
          break;
        }

        if (!isKeyError) {
          return res.status(r.status).json(data);
        }
      }
    }

    return res.status(lastStatus).json(lastData || { error: "All keys and models failed" });
  } catch (e) {
    return res.status(500).json({ error: e.message || "Internal Server Error" });
  }
}
