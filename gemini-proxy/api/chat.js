export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }
  if (req.method === "GET") {
    return res.status(200).json({ ok: true, message: "Proxy is running. Use POST with { contents }." });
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

    // Приводим формат к стандарту Gemini API, если клиент прислал content / imageDataUrl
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

    const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: formattedContents,
          systemInstruction: {
            parts: [{ text: "Ты вежливый ИИ-помощник на сайте. Отвечай кратко и по делу на русском языке." }]
          }
        })
      }
    );

    const data = await r.json();
    return res.status(r.status).json(data);
  } catch (e) {
    return res.status(500).json({ error: e.message || "Internal Server Error" });
  }
}
