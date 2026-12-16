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

    // Актуальная базовая модель серии 2.5 (вместо flash-lite)
    const model = "gemini-3.5-flash-lite";

    let body = req.body;
    if (typeof body === "string") {
      try {
        body = body ? JSON.parse(body) : {};
      } catch {
        return res.status(400).json({ error: "Invalid JSON body" });
      }
    } else if (!body || typeof body !== "object") {
      body = {};
    }

    if (!Array.isArray(body.contents) || body.contents.length === 0) {
      return res.status(400).json({ error: "Field 'contents' must be a non-empty array" });
    }

    const payload = {
      contents: body.contents,
      systemInstruction: {
        parts: [{ text: "Ты вежливый ИИ-помощник на сайте. Отвечай кратко и по делу на русском языке." }]
      },
      generationConfig: {
        // Для чат-бота на сайте отключаем глубокое размышление (thinkingBudget: 0),
        // чтобы ответы приходили максимально быстро и не тратились лишние токены.
        // Уберите thinkingConfig или задайте число > 0, если нужны сложные рассуждения.
        thinkingConfig: {
          thinkingBudget: 0
        }
      }
    };

    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }
    );

    const data = await r.json();
    return res.status(r.status).json(data);
  } catch (e) {
    return res.status(500).json({ error: e.message || "Internal Server Error" });
  }
}
