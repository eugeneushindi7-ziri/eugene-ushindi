const RESEND_API_URL = "https://api.resend.com/emails";
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 5;
const recentRequests = new Map();

function respond(res, status, body) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  return res.status(status).json(body);
}

function isRateLimited(ip, now) {
  const recent = (recentRequests.get(ip) || []).filter((time) => now - time < RATE_LIMIT_WINDOW_MS);
  recent.push(now);
  recentRequests.set(ip, recent);

  if (recentRequests.size > 5000) recentRequests.clear();
  return recent.length > RATE_LIMIT_MAX;
}

function cleanHeader(value) {
  return value.replace(/[\r\n]+/g, " ").trim();
}

module.exports = async function contactHandler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return respond(res, 405, { ok: false, message: "Méthode non autorisée." });
  }

  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    try {
      if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) {
        return respond(res, 403, { ok: false, message: "Origine non autorisée." });
      }
    } catch {
      return respond(res, 403, { ok: false, message: "Origine non autorisée." });
    }
  }

  const contentType = req.headers["content-type"] || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return respond(res, 415, { ok: false, message: "Format de requête invalide." });
  }

  let payload = req.body;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      return respond(res, 400, { ok: false, message: "Requête illisible." });
    }
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return respond(res, 400, { ok: false, message: "Requête invalide." });
  }

  const name = typeof payload.name === "string" ? payload.name.trim() : "";
  const email = typeof payload.email === "string" ? payload.email.trim() : "";
  const subject = typeof payload.subject === "string" ? payload.subject.trim() : "";
  const message = typeof payload.message === "string" ? payload.message.trim() : "";

  const validationErrors = [];
  if (!name || name.length > 80) validationErrors.push("Le nom est obligatoire (80 caractères maximum).");
  if (email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    validationErrors.push("Saisissez une adresse e-mail valide.");
  }
  if (!subject || subject.length > 120) {
    validationErrors.push("Le sujet est obligatoire (120 caractères maximum).");
  }
  if (!message || message.length > 4000) {
    validationErrors.push("Le message est obligatoire (4000 caractères maximum).");
  }

  if (validationErrors.length) {
    return respond(res, 422, {
      ok: false,
      message: validationErrors.join(" "),
    });
  }

  const forwardedFor = req.headers["x-forwarded-for"];
  const ip =
    (typeof forwardedFor === "string" ? forwardedFor.split(",")[0].trim() : "") ||
    req.socket?.remoteAddress ||
    "unknown";
  if (isRateLimited(ip, Date.now())) {
    return respond(res, 429, {
      ok: false,
      message: "Trop de messages envoyés. Réessayez dans quelques minutes.",
    });
  }

  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.CONTACT_FROM_EMAIL;
  const to = process.env.CONTACT_TO_EMAIL;
  if (!apiKey || !from || !to) {
    return respond(res, 503, {
      ok: false,
      message: "L’envoi n’est pas encore configuré. Réessayez plus tard ou utilisez le lien e-mail.",
    });
  }

  try {
    const response = await fetch(RESEND_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [to],
        reply_to: email,
        subject: `[Portfolio] ${cleanHeader(subject)}`,
        text: [`Nom : ${cleanHeader(name)}`, `E-mail : ${email}`, `Sujet : ${cleanHeader(subject)}`, "", message].join(
          "\n",
        ),
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      console.error("[contact] Resend a refusé l’envoi", response.status);
      return respond(res, 502, {
        ok: false,
        message: "Le message n’a pas pu être envoyé. Réessayez ou utilisez le lien e-mail.",
      });
    }

    return respond(res, 200, { ok: true });
  } catch (error) {
    console.error("[contact] Service d’envoi indisponible", error);
    return respond(res, 502, {
      ok: false,
      message: "Le service d’envoi est momentanément indisponible. Réessayez.",
    });
  }
};
