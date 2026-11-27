const express = require("express");
const path = require("path");
const fs = require("fs");
const nodemailer = require("nodemailer");
const crypto = require("crypto"); // node:crypto — el `crypto` global es Web Crypto y no trae randomBytes
const { marked } = require("marked");
const compression = require("compression");

const app = express();
const PORT = process.env.PORT || 3000;

// ============================================================
// Config (vía env vars de EasyPanel)
// ============================================================
const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const SMTP_PORT = parseInt(process.env.SMTP_PORT || "587", 10);
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const TO_EMAIL = process.env.TO_EMAIL || "cuadrado.mario@aromasdete.com";
const FROM_LABEL = process.env.FROM_LABEL || "Inhumario · app.inhumario.com";

if (!SMTP_USER || !SMTP_PASS) {
  console.warn("[WARN] SMTP_USER / SMTP_PASS no configurados. El formulario no enviará emails.");
}

const transporter = nodemailer.createTransport({
  host: SMTP_HOST,
  port: SMTP_PORT,
  secure: SMTP_PORT === 465,
  auth: SMTP_USER && SMTP_PASS ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
});

// ============================================================
// Rate limit muy simple por IP (memoria, sin Redis)
// ============================================================
const RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hora
const RATE_MAX = 5; // 5 envíos por IP/hora
const ipHits = new Map();

function rateLimit(ip) {
  const now = Date.now();
  const hits = (ipHits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (hits.length >= RATE_MAX) return false;
  hits.push(now);
  ipHits.set(ip, hits);
  return true;
}

// Limpieza periódica (cada hora)
setInterval(() => {
  const now = Date.now();
  for (const [ip, hits] of ipHits) {
    const fresh = hits.filter((t) => now - t < RATE_WINDOW_MS);
    if (fresh.length === 0) ipHits.delete(ip);
    else ipHits.set(ip, fresh);
  }
}, RATE_WINDOW_MS);

// ============================================================
// Middlewares
// ============================================================
app.set("trust proxy", true);
app.use(compression());

// ============================================================
// SEO: una sola URL por página — host canónico (www), sin barra final y sin alias.
// Antes respondían 200 inhumario.com y www.inhumario.com y Google indexaba las dos.
// ============================================================
const CANONICAL_HOST = "www.inhumario.com";
const ALIAS = { "/reseñas": "/resenas", "/asistentes": "/asistentes-virtuales" };
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const p = req.path;
  // Assets, nav.js, API y descargas se sirven en los dos hosts: los cargan otros
  // dominios con fetch/CORS y una redirección sin cabeceras CORS los rompería.
  if (p.startsWith("/assets/") || p.startsWith("/api/") || p.startsWith("/descargas/") || p === "/nav.js") return next();
  let target = p;
  try { target = decodeURIComponent(p); } catch { /* ruta mal codificada: se queda como viene */ }
  if (target.length > 1 && target.endsWith("/")) target = target.replace(/\/+$/, "") || "/";
  if (ALIAS[target]) target = ALIAS[target];
  const changed = target !== p && encodeURI(target) !== p;
  const wrongHost = req.hostname === "inhumario.com";
  if (!wrongHost && !changed) return next();
  const i = req.originalUrl.indexOf("?");
  const qs = i === -1 ? "" : req.originalUrl.slice(i);
  res.redirect(301, (wrongHost ? `https://${CANONICAL_HOST}` : "") + encodeURI(target) + qs);
});
app.use(express.json({ limit: "20kb" }));
app.use(express.urlencoded({ extended: false, limit: "20kb" }));

// Static
app.use(express.static(path.join(__dirname, "public"), {
  setHeaders: (res, filePath) => {
    const file = path.basename(filePath);
    // nav.js: CORS abierto (lo cargan sub-webs como app.inhumario.com) + cache corto
    if (file === "nav.js") {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    } else if (file === "logo.png" || file === "logo-white.png" || file === "banner-linkedin.png" || file === "icon-square.png" || file === "icon-square-512.png" || file === "portada-fb.png") {
      // Logos también CORS abierto (los carga nav.js desde otros dominios)
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=604800");
    } else if (/\.(css|js|png|jpe?g|webp|svg|gif|ico|woff2?|ttf|eot)$/.test(filePath)) {
      // Todo lo de /assets con CORS abierto: son piezas públicas pensadas para
      // incrustarse fuera (imágenes de posts que suben IG/FB por URL, y la
      // publicación por navegador, que las lee con fetch desde linkedin.com).
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader("Access-Control-Allow-Origin", "*");
      }
      res.setHeader("Cache-Control", "public, max-age=604800, immutable");
    } else if (/\.html$|\.xml$/.test(filePath)) {
      res.setHeader("Cache-Control", "no-cache, must-revalidate");
    }
  },
}));

// Security headers — X-Frame-Options no en nav.js para que pueda embeberse
app.use((req, res, next) => {
  if (!req.path.startsWith("/nav.js")) {
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

// ============================================================
// API
// ============================================================
function isEmail(v) {
  return typeof v === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 200;
}
function isPhone(v) {
  return typeof v === "string" && /^[+0-9\s().-]{6,30}$/.test(v);
}
function clean(v, max = 2000) {
  if (typeof v !== "string") return "";
  return v.trim().slice(0, max);
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );
}

app.post("/api/contact", async (req, res) => {
  const ip = (req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();

  // Honeypot anti-bot
  if (req.body.website && req.body.website.length > 0) {
    return res.status(200).json({ ok: true }); // fingir éxito al bot
  }

  if (!rateLimit(ip)) {
    return res.status(429).json({ ok: false, error: "Demasiados envíos. Inténtalo más tarde." });
  }

  const name = clean(req.body.name, 120);
  const email = clean(req.body.email, 200);
  const phone = clean(req.body.phone, 30);
  const message = clean(req.body.message, 4000);
  const tienda = clean(req.body.tienda, 300);

  const errors = [];
  if (!name) errors.push("Falta el nombre.");
  if (!isEmail(email)) errors.push("Email no válido.");
  if (!isPhone(phone)) errors.push("Teléfono no válido.");
  if (!message) errors.push("Falta el mensaje.");

  if (errors.length) {
    return res.status(400).json({ ok: false, error: errors.join(" ") });
  }

  // Construir email
  const subject = `Petición desde app.inhumario.com — ${name}`;
  const text = [
    `Nueva petición desde app.inhumario.com`,
    ``,
    `Nombre: ${name}`,
    `Email:  ${email}`,
    `Teléfono: ${phone}`,
    tienda ? `Tienda / web: ${tienda}` : null,
    ``,
    `Mensaje:`,
    message,
    ``,
    `---`,
    `IP: ${ip}`,
    `User-Agent: ${req.headers["user-agent"] || "—"}`,
    `Fecha: ${new Date().toISOString()}`,
  ].filter(Boolean).join("\n");

  const html = `
    <div style="font-family: -apple-system, system-ui, sans-serif; max-width: 560px; color:#111;">
      <h2 style="margin:0 0 16px;">Nueva petición desde <a href="https://app.inhumario.com">app.inhumario.com</a></h2>
      <table style="width:100%; border-collapse: collapse;">
        <tr><td style="padding:6px 0; color:#666; width:120px;">Nombre</td><td><strong>${escapeHtml(name)}</strong></td></tr>
        <tr><td style="padding:6px 0; color:#666;">Email</td><td><a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a></td></tr>
        <tr><td style="padding:6px 0; color:#666;">Teléfono</td><td><a href="tel:${escapeHtml(phone)}">${escapeHtml(phone)}</a></td></tr>
        ${tienda ? `<tr><td style="padding:6px 0; color:#666;">Tienda</td><td>${escapeHtml(tienda)}</td></tr>` : ""}
      </table>
      <h3 style="margin:24px 0 8px;">Mensaje</h3>
      <div style="white-space: pre-wrap; background:#F7F7F7; padding:14px; border-left:3px solid #111;">${escapeHtml(message)}</div>
      <hr style="border:0; border-top:1px solid #E5E5E5; margin:24px 0;">
      <p style="font-size:12px; color:#999;">IP: ${escapeHtml(ip)} · ${new Date().toLocaleString("es-ES")}</p>
    </div>
  `;

  if (!SMTP_USER || !SMTP_PASS) {
    console.log("[FORM] sin SMTP configurado, payload:", { name, email, phone, message, tienda });
    return res.status(500).json({ ok: false, error: "Servicio de email no configurado." });
  }

  try {
    await transporter.sendMail({
      from: `"${FROM_LABEL}" <${SMTP_USER}>`,
      to: TO_EMAIL,
      replyTo: email,
      subject,
      text,
      html,
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error("[FORM] error envío:", err.message);
    return res.status(500).json({ ok: false, error: "No se pudo enviar el email. Inténtalo más tarde." });
  }
});

// Newsletter: desde 2026-07-27 el alta va a Mautic (mismo flujo que la guía).
// Se mantiene la ruta por compatibilidad con páginas cacheadas.
app.post("/api/newsletter", (req, res) => altaGuia(req, res, "newsletter"));

// ── Arranque de prueba desde la landing ────────────────────────────────────
// El visitante escribe empresa + email aquí; la contraseña la elige ya en la
// app (que es quien tiene la BD y el cifrado — no se duplica esa lógica).
// Para no pasar el email por la URL, los datos se guardan en memoria bajo un
// token efímero que la app canjea una sola vez.
const prefills = new Map(); // token -> { empresa, email, expira }
const PREFILL_TTL_MS = 20 * 60 * 1000;

function limpiaPrefills() {
  const ahora = Date.now();
  for (const [t, v] of prefills) if (v.expira < ahora) prefills.delete(t);
}
setInterval(limpiaPrefills, 5 * 60 * 1000).unref();

app.post("/api/prefill", (req, res) => {
  const ip = (req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
  if (req.body.website && req.body.website.length > 0) {
    return res.status(200).json({ ok: true, token: "" }); // honeypot
  }
  if (!rateLimit(ip)) {
    return res.status(429).json({ ok: false, error: "Demasiados intentos. Espera un momento." });
  }
  const empresa = clean(req.body.empresa, 120);
  const email = clean(req.body.email, 200);
  if (!empresa) return res.status(400).json({ ok: false, error: "Escribe el nombre de tu tienda." });
  if (!isEmail(email)) return res.status(400).json({ ok: false, error: "Escribe un email válido." });

  limpiaPrefills();
  if (prefills.size > 5000) return res.status(503).json({ ok: false, error: "Servicio saturado. Inténtalo en un minuto." });

  const token = crypto.randomBytes(12).toString("base64url");
  prefills.set(token, { empresa, email, expira: Date.now() + PREFILL_TTL_MS });
  return res.json({ ok: true, token });
});

// La app llama a este endpoint (servidor a servidor) para recuperar los datos.
// Un solo uso: se borra al leerlo.
app.get("/api/prefill/:token", (req, res) => {
  const v = prefills.get(req.params.token);
  if (!v || v.expira < Date.now()) {
    prefills.delete(req.params.token);
    return res.status(404).json({ ok: false });
  }
  prefills.delete(req.params.token);
  return res.json({ ok: true, empresa: v.empresa, email: v.email });
});

// Lead magnet: alta en Mautic (m.inhumario.com) vía submit del formulario.
// El email con el enlace de la guía lo envía Mautic (campaña de bienvenida).
const MAUTIC_BASE = process.env.MAUTIC_BASE || "https://m.inhumario.com";
const MAUTIC_GUIA_FORM_ID = process.env.MAUTIC_GUIA_FORM_ID; // id del form "guia-automatizaciones"
const MAUTIC_FORM_KEY = process.env.MAUTIC_FORM_KEY || ""; // clave compartida con Mautic (Infisical mautic_inhumario)
if (!MAUTIC_FORM_KEY) console.error("[GUIA] ⚠️ MAUTIC_FORM_KEY vacía: Mautic rechazará (403) todas las altas de la guía");

// ── Antibots del formulario de la guía (25-11-2026) ─────────────────────────
// Sin captcha visible. Filtros en el servidor; al bot se le finge éxito:
//  1) campo trampa `website` (ya existía);
//  2) token firmado `ft` con la hora de carga de la página (GET /api/ft): sin
//     token válido, o enviado a menos de FT_MIN_MS de cargar → bot;
//  3) Gmail con 4 o más puntos en el usuario (p. ej. a.b.c.d.e1@gmail.com) → bot.
// El secreto se deriva de env ya existentes para que sobreviva a los redeploys.
const FT_SECRET = process.env.FORM_SECRET || crypto.createHash("sha256")
  .update("inhumario-ft|" + (SMTP_PASS || "") + "|" + (MAUTIC_GUIA_FORM_ID || "")).digest("hex");
const FT_MIN_MS = 3000;                 // nadie escribe su email en menos de 3 s
const FT_MAX_MS = 48 * 60 * 60 * 1000;  // pestaña abierta hasta 2 días

function firmaFt(ts) {
  return crypto.createHmac("sha256", FT_SECRET).update(String(ts)).digest("base64url").slice(0, 22);
}
app.get("/api/ft", (req, res) => {
  res.set("Cache-Control", "no-store");
  const ts = Date.now();
  res.json({ t: `${ts}.${firmaFt(ts)}` });
});
// Motivos con los que se devuelve error visible ("recarga la página") en vez de
// fingir éxito: una persona con la página antigua en caché o sin token puede
// reintentar; al bot le da igual.
const FT_RECARGAR = new Set(["sin_token", "token_falso", "token_caducado"]);

// null si pasa; si no, el motivo (solo para el log).
function motivoBot(req, email, origen) {
  if (req.body.website && String(req.body.website).length > 0) return "honeypot";
  const m = /^([^@]+)@(gmail|googlemail)\.com$/i.exec(email || "");
  if (m && (m[1].match(/\./g) || []).length >= 4) return "gmail_puntos";
  // Alta de servidor a servidor desde la app de reseñas (App Respuesta de
  // opiniones, main.py → /api/newsletter, origen "alta-app"): no tiene token.
  // Un navegador siempre manda cabecera Origin en un POST con fetch.
  if (origen === "alta-app" && !req.headers.origin) return null;
  // 25/26-11: altas basura con token válido y respetando los 3 s → navegadores
  // automatizados que ejecutan la página. Una persona nunca da webdriver=true.
  if (String(req.body.wd || "") === "1") return "webdriver";
  if (/HeadlessChrome|PhantomJS|Puppeteer|Playwright|Selenium|python-requests|curl\/|node-fetch|axios/i
      .test(String(req.headers["user-agent"] || ""))) return "ua_automatizado";
  const [tsStr, sig] = String(req.body.ft || "").split(".");
  const ts = parseInt(tsStr, 10);
  if (!ts || !sig) return "sin_token";
  const a = Buffer.from(String(sig)), b = Buffer.from(firmaFt(ts));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return "token_falso";
  const edad = Date.now() - ts;
  if (edad < FT_MIN_MS) return "demasiado_rapido";
  if (edad > FT_MAX_MS) return "token_caducado";
  return null;
}
function enmascara(email) {
  const [u, d] = String(email || "").split("@");
  return (u || "").slice(0, 3) + "***@" + (d || "");
}
// Señales del navegador para el log (sin datos personales).
function senales(req) {
  const h = req.headers;
  return `origin=${h.origin || "-"} referer=${h.referer || "-"} sfs=${h["sec-fetch-site"] || "-"}` +
    ` lang=${(h["accept-language"] || "-").slice(0, 20)} ua=${String(h["user-agent"] || "-").slice(0, 160)}`;
}

// Alta en Mautic (submit del form de la guía). true si Mautic la aceptó.
async function enviarAMautic(email, origen, ip) {
  const body = new URLSearchParams();
  body.set("mauticform[email]", email);
  body.set("mauticform[origen]", origen);
  body.set("mauticform[formId]", MAUTIC_GUIA_FORM_ID);
  body.set("mauticform[return]", "");
  body.set("mauticform[formName]", "guia_autom");
  const r = await fetch(`${MAUTIC_BASE}/form/submit?formId=${MAUTIC_GUIA_FORM_ID}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Forwarded-For": ip,
      // Mautic (Apache, conf zz-formguard) rechaza todo POST a /form/submit sin esta clave:
      // así solo entra lo que pasa por aquí.
      ...(MAUTIC_FORM_KEY ? { "X-Form-Key": MAUTIC_FORM_KEY } : {}),
    },
    body: body.toString(),
    redirect: "manual", // Mautic responde 302 al terminar
  });
  if (r.status >= 400) {
    console.error("[GUIA] Mautic", r.status, (await r.text()).slice(0, 300));
    return false;
  }
  return true;
}

// ── Doble confirmación por correo (27-11-2026) ──────────────────────────────
// El 26-11 se coló un alta con navegador real (wd=0, Chrome normal, salida de
// Tor) y el email de un tercero: nada en la petición la distingue de una
// persona. Desde ahora el formulario NO da de alta en Mautic: manda un correo
// con un enlace firmado y el alta se hace cuando el dueño del buzón pulsa el
// botón de la página de confirmación (botón con POST: los antivirus de correo
// que abren los enlaces no confirman solos). Sin confirmación no hay contacto.
const SES_SMTP_HOST = process.env.SES_SMTP_HOST;
const SES_SMTP_PORT = parseInt(process.env.SES_SMTP_PORT || "587", 10);
const SES_SMTP_USER = process.env.SES_SMTP_USER;
const SES_SMTP_PASSWORD = process.env.SES_SMTP_PASSWORD;
const GUIA_FROM = process.env.GUIA_FROM || '"Mario de Inhumario" <hola@inhumario.com>' /* mismo remitente que los correos de Mautic */;
const SITIO = process.env.SITIO_URL || "https://www.inhumario.com";
const GUIA_PDF = "/descargas/guia-automatizaciones-inhumario.pdf";
const DOI_ACTIVA = !!(SES_SMTP_HOST && SES_SMTP_USER && SES_SMTP_PASSWORD);
if (!DOI_ACTIVA) console.error("[GUIA] ⚠️ SES_SMTP_* sin configurar: no hay doble confirmación, las altas van directas a Mautic");
const mailerGuia = DOI_ACTIVA ? nodemailer.createTransport({
  host: SES_SMTP_HOST,
  port: SES_SMTP_PORT,
  secure: SES_SMTP_PORT === 465,
  auth: { user: SES_SMTP_USER, pass: SES_SMTP_PASSWORD },
}) : null;
const DOI_MAX_MS = 7 * 24 * 60 * 60 * 1000;   // el enlace vale 7 días
const DOI_REENVIO_MS = 10 * 60 * 1000;        // un correo por dirección cada 10 min
const DOI_MAX_DIA = 3;                        // y como mucho 3 al día
const MSG_CONFIRMA = "✅ Casi está: te acabo de enviar un correo para confirmar tu email. Ábrelo, pulsa el botón y la guía es tuya.";
const doiEnviados = new Map();    // email -> [horas de envío] (freno al bombardeo de un buzón)
const doiConfirmados = new Map(); // firma -> hora (un enlace da de alta una sola vez)
setInterval(() => {
  const ahora = Date.now();
  for (const [e, ts] of doiEnviados) {
    const vivos = ts.filter((t) => ahora - t < 24 * 60 * 60 * 1000);
    if (vivos.length) doiEnviados.set(e, vivos); else doiEnviados.delete(e);
  }
  for (const [s, t] of doiConfirmados) if (ahora - t > DOI_MAX_MS) doiConfirmados.delete(s);
}, 60 * 60 * 1000).unref();

function firmaDoi(payload) {
  return crypto.createHmac("sha256", FT_SECRET).update("doi|" + payload).digest("base64url").slice(0, 32);
}
function tokenDoi(email, origen) {
  const payload = Buffer.from(JSON.stringify({ e: email, o: origen, t: Date.now() })).toString("base64url");
  return `${payload}.${firmaDoi(payload)}`;
}
// { email, origen, firma } si el enlace es bueno; { error: "falso" | "caducado" } si no.
function leeDoi(token) {
  const [payload, sig] = String(token || "").split(".");
  if (!payload || !sig) return { error: "falso" };
  const a = Buffer.from(sig), b = Buffer.from(firmaDoi(payload));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { error: "falso" };
  let d;
  try { d = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return { error: "falso" }; }
  if (!d || !isEmail(d.e) || !d.t) return { error: "falso" };
  if (Date.now() - d.t > DOI_MAX_MS) return { error: "caducado" };
  return { email: d.e, origen: clean(d.o, 60) || "blog", firma: sig, pedido: d.t };
}

async function enviaConfirmacion(email, origen) {
  const enlace = `${SITIO}/guia/confirmar?c=${tokenDoi(email, origen)}`;
  const text = [
    "Hola:",
    "",
    "Alguien —espero que tú— ha pedido en inhumario.com la guía «Las automatizaciones que usamos en nuestra propia tienda».",
    "",
    "Para enviártela solo falta confirmar que este correo es tuyo. Abre este enlace y pulsa el botón:",
    enlace,
    "",
    "El enlace vale 7 días. Si no has sido tú, no hagas nada: sin confirmación no te apunto a nada ni te llegará ningún correo más.",
    "",
    "Mario Cuadrado",
    "Inhumario · inhumario.com",
  ].join("\n");
  const html = `
<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; max-width:560px; margin:0 auto; padding:8px 4px; color:#111; font-size:16px; line-height:1.6;">
  <p style="margin:0 0 16px;">Hola:</p>
  <p style="margin:0 0 16px;">Alguien —espero que tú— ha pedido en inhumario.com la guía <strong>«Las automatizaciones que usamos en nuestra propia tienda»</strong>.</p>
  <p style="margin:0 0 22px;">Para enviártela solo falta confirmar que este correo es tuyo:</p>
  <p style="margin:0 0 26px;"><a href="${escapeHtml(enlace)}" style="display:inline-block; background:#FF8080; color:#111; font-weight:700; text-decoration:none; padding:13px 24px; border-radius:8px;">Confirmar y recibir la guía</a></p>
  <p style="margin:0 0 22px; color:#969698; font-size:14px;">El enlace vale 7 días. Si no has sido tú, no hagas nada: sin confirmación no te apunto a nada ni te llegará ningún correo más.</p>
  <p style="margin:0;">Mario Cuadrado<br><span style="color:#969698;">Inhumario · <a href="https://www.inhumario.com" style="color:#969698;">inhumario.com</a></span></p>
</div>`;
  await mailerGuia.sendMail({
    from: GUIA_FROM,
    to: email,
    subject: "Confirma tu email y te envío la guía",
    text,
    html,
  });
}

async function altaGuia(req, res, origenPorDefecto) {
  const ip = (req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
  const email = clean(req.body.email, 200);
  const origen = clean(req.body.origen, 60) || origenPorDefecto;
  const okMsg = DOI_ACTIVA ? MSG_CONFIRMA : undefined; // lo mismo para el bot que para la persona
  const bot = motivoBot(req, email, origen);
  if (bot) {
    console.warn(`[GUIA] descartado (${bot}) ip=${ip} origen=${origen} email=${enmascara(email)}`);
    if (FT_RECARGAR.has(bot)) {
      return res.status(400).json({ ok: false, error: "La página ha caducado: recárgala e inténtalo de nuevo." });
    }
    return res.status(200).json({ ok: true, msg: okMsg }); // fingir éxito al bot
  }
  if (!rateLimit(ip)) {
    return res.status(429).json({ ok: false, error: "Demasiados envíos. Inténtalo más tarde." });
  }
  if (!isEmail(email)) {
    return res.status(400).json({ ok: false, error: "Email no válido." });
  }
  if (!MAUTIC_GUIA_FORM_ID) {
    console.error("[GUIA] MAUTIC_GUIA_FORM_ID no configurado");
    return res.status(500).json({ ok: false, error: "Servicio no disponible." });
  }
  // La app de reseñas da de alta de servidor a servidor a quien ya se ha
  // registrado en ella (misma excepción que en motivoBot): va directa a Mautic.
  const deLaApp = origen === "alta-app" && !req.headers.origin;
  try {
    if (DOI_ACTIVA && !deLaApp) {
      const clave = email.toLowerCase();
      const ahora = Date.now();
      const previos = (doiEnviados.get(clave) || []).filter((t) => ahora - t < 24 * 60 * 60 * 1000);
      if (previos.length >= DOI_MAX_DIA || (previos.length && ahora - previos[previos.length - 1] < DOI_REENVIO_MS)) {
        console.warn(`[GUIA] confirmación no reenviada (ya enviada) ip=${ip} origen=${origen} email=${enmascara(email)}`);
        return res.json({ ok: true, msg: okMsg });
      }
      await enviaConfirmacion(email, origen);
      previos.push(ahora);
      doiEnviados.set(clave, previos);
      // Rastro de cada petición que pasa los filtros, para afinar los antibots.
      console.log(`[GUIA] confirmación enviada ip=${ip} origen=${origen} email=${enmascara(email)} wd=${req.body.wd ?? "-"} ${senales(req)}`);
      return res.json({ ok: true, msg: okMsg });
    }
    if (!(await enviarAMautic(email, origen, ip))) {
      return res.status(500).json({ ok: false, error: "No se pudo completar el alta. Inténtalo más tarde." });
    }
    console.log(`[GUIA] aceptada ip=${ip} origen=${origen} email=${enmascara(email)} wd=${req.body.wd ?? "-"} ${senales(req)}`);
    return res.json({ ok: true });
  } catch (err) {
    console.error("[GUIA] error:", err.message);
    return res.status(500).json({ ok: false, error: "No se pudo completar el alta. Inténtalo más tarde." });
  }
}

app.post("/api/guia", (req, res) => altaGuia(req, res, "blog"));

// Página a la que lleva el enlace del correo. GET solo enseña el botón; el
// alta en Mautic se hace con el POST del botón.
function paginaConfirmar(res, { estado = 200, eyebrow, titulo, texto, cuerpo }) {
  res.status(estado);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer"); // el enlace lleva el token: que no viaje a otros sitios
  res.send(pageShell({
    title: `${titulo} · Inhumario`,
    description: "Confirmación del email para recibir la guía de automatizaciones de Inhumario.",
    robots: "noindex, nofollow",
    sinGuia: true,
    content: `
<section class="blog-hero dark" style="background:#111;">
  <div class="wrap">
    <div class="eyebrow">${escapeHtml(eyebrow)}</div>
    <h1 style="font-size:clamp(30px,4.6vw,50px); color:#fff;">${escapeHtml(titulo)}</h1>
    <p class="lead">${escapeHtml(texto)}</p>
  </div>
</section>
<section style="padding:60px 0 80px;">
  <div class="wrap">
    ${cuerpo}
  </div>
</section>`,
  }));
}
const BTN_CORAL = "display:inline-block; padding:14px 26px; border-radius:8px; border:0; background:#FF8080; color:#111; font-weight:700; font-size:1.05rem; cursor:pointer; text-decoration:none;";
function enlaceMalo(res, error) {
  return paginaConfirmar(res, {
    estado: error === "caducado" ? 410 : 400,
    eyebrow: "Guía gratuita",
    titulo: error === "caducado" ? "Este enlace ha caducado." : "Este enlace no es válido.",
    texto: "Pide la guía otra vez y te mando un enlace nuevo al momento.",
    cuerpo: `<a href="/?de=reintento#guia" style="${BTN_CORAL}">Pedir la guía de nuevo</a>`,
  });
}

app.get("/guia/confirmar", (req, res) => {
  const d = leeDoi(req.query.c);
  if (d.error) return enlaceMalo(res, d.error);
  return paginaConfirmar(res, {
    eyebrow: "Último paso",
    titulo: "Confirma tu email y la guía es tuya.",
    texto: `Vamos a enviarla a ${d.email}.`,
    cuerpo: `<form method="POST" action="/guia/confirmar">
      <input type="hidden" name="c" value="${escapeHtml(String(req.query.c))}">
      <button type="submit" style="${BTN_CORAL}">Confirmar y recibir la guía</button>
    </form>
    <p style="color:var(--mute); margin-top:18px;">Si no has pedido la guía, cierra esta página: no te apuntaremos a nada.</p>`,
  });
});

app.post("/guia/confirmar", async (req, res) => {
  const ip = (req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
  const d = leeDoi(req.body.c);
  if (d.error) return enlaceMalo(res, d.error);
  try {
    if (!doiConfirmados.has(d.firma)) {
      if (!(await enviarAMautic(d.email, d.origen, ip))) throw new Error("Mautic no aceptó el alta");
      doiConfirmados.set(d.firma, Date.now());
      console.log(`[GUIA] aceptada (confirmada por correo) ip=${ip} origen=${d.origen} email=${enmascara(d.email)}` +
        ` espera=${Math.round((Date.now() - d.pedido) / 1000)}s ${senales(req)}`);
    }
  } catch (err) {
    console.error("[GUIA] error al confirmar:", err.message);
    return paginaConfirmar(res, {
      estado: 500,
      eyebrow: "Guía gratuita",
      titulo: "No he podido completar el alta.",
      texto: "Vuelve a pulsar el enlace del correo dentro de unos minutos.",
      cuerpo: "",
    });
  }
  return paginaConfirmar(res, {
    eyebrow: "Confirmado",
    titulo: "Hecho: la guía va de camino a tu correo.",
    texto: "Si prefieres no esperar, también puedes descargarla aquí mismo.",
    cuerpo: `<a href="${GUIA_PDF}" style="${BTN_CORAL}">Descargar la guía (PDF)</a>
    <p style="margin-top:22px;"><a href="/blog">Mientras llega, los casos del blog →</a></p>`,
  });
});

app.get("/api/health", (req, res) => res.json({ ok: true, version: "1.0" }));

// ============================================================
// Blog — artículos markdown en content/blog/*.md
// Frontmatter: title, description, date (YYYY-MM-DD), slug y cover opcionales.
// Un post con fecha futura no se publica hasta que llegue el día.
// ============================================================
const BLOG_DIR = path.join(__dirname, "content", "blog");
const BLOG_TTL_MS = 60 * 1000;
let blogCache = { at: 0, posts: [] };

function hoyMadrid() {
  // YYYY-MM-DD en hora española (en-CA da formato ISO)
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(new Date());
}

function parseFrontmatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { meta: {}, body: raw };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i === -1) continue;
    meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body: raw.slice(m[0].length) };
}

const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
function fechaBonita(iso) {
  const [y, mo, d] = iso.split("-").map(Number);
  if (!y || !mo || !d) return iso;
  return `${d} de ${MESES[mo - 1]} de ${y}`;
}

function loadPosts() {
  const now = Date.now();
  if (now - blogCache.at < BLOG_TTL_MS) return blogCache.posts;
  const posts = [];
  let files = [];
  try {
    files = fs.readdirSync(BLOG_DIR).filter((f) => f.endsWith(".md") && !f.startsWith("README"));
  } catch { /* sin carpeta de blog aún */ }
  const hoy = hoyMadrid();
  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(BLOG_DIR, file), "utf8");
      const { meta, body } = parseFrontmatter(raw);
      const base = file.replace(/\.md$/, "");
      const slug = (meta.slug || base.replace(/^\d{4}-\d{2}-\d{2}-/, "")).toLowerCase();
      const date = meta.date || (base.match(/^\d{4}-\d{2}-\d{2}/) || [""])[0];
      if (!meta.title || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        console.warn(`[BLOG] ${file}: falta title o date (YYYY-MM-DD) — no se publica`);
        continue;
      }
      if (date > hoy) continue; // programado a futuro
      const minutos = Math.max(1, Math.round(body.split(/\s+/).length / 200));
      posts.push({
        slug,
        date,
        fecha: fechaBonita(date),
        minutos,
        title: meta.title,
        description: meta.description || "",
        metaDescription: meta.meta_description || "",
        updated: /^\d{4}-\d{2}-\d{2}$/.test(meta.updated || "") ? meta.updated : "",
        cover: meta.cover || "",
        html: marked.parse(body),
      });
    } catch (err) {
      console.error(`[BLOG] error leyendo ${file}:`, err.message);
    }
  }
  posts.sort((a, b) => b.date.localeCompare(a.date));
  blogCache = { at: now, posts };
  return posts;
}

// Meta description: Google corta hacia los 155-160 caracteres. La entradilla del
// artículo puede ser larga; para la etiqueta se recorta en un límite de frase o palabra.
function metaDesc(s, max = 158) {
  s = String(s || "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const frase = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "));
  if (frase > 110) return cut.slice(0, frase + 1);
  return cut.slice(0, cut.lastIndexOf(" ")).replace(/[,;:—–-]+$/, "").trim() + "…";
}

// JSON-LD seguro para incrustar en <script>
function ld(obj) {
  return JSON.stringify(obj).replace(/</g, "\\u003c");
}

const OG_DEFAULT = "https://www.inhumario.com/assets/og-blog.png";
const PUBLISHER = {
  "@type": "Organization",
  "name": "Inhumario",
  "url": "https://www.inhumario.com/",
  "logo": { "@type": "ImageObject", "url": "https://www.inhumario.com/assets/icon-square-512.png" },
};

function pageShell({ title, description, canonical, ogImage, ogType, robots, extraHead, jsonld, content, sinGuia }) {
  const desc = metaDesc(description);
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#111111">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(desc)}">
${robots ? `<meta name="robots" content="${escapeHtml(robots)}">` : ""}
<meta property="og:site_name" content="Inhumario">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(desc)}">
<meta property="og:type" content="${escapeHtml(ogType || "website")}">
${canonical ? `<meta property="og:url" content="${escapeHtml(canonical)}">` : ""}
<meta property="og:image" content="${escapeHtml(ogImage || OG_DEFAULT)}">
<meta property="og:locale" content="es_ES">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(desc)}">
<meta name="twitter:image" content="${escapeHtml(ogImage || OG_DEFAULT)}">
${extraHead || ""}
${canonical ? `<link rel="canonical" href="${escapeHtml(canonical)}">` : ""}
<link rel="icon" type="image/png" href="/assets/logo.png">
<link rel="stylesheet" href="/styles.css?v=6">
${jsonld ? `<script type="application/ld+json">${jsonld}</script>` : ""}
</head>
<body>

<div id="inhumario-nav"></div>
<script src="/nav.js?v=2"></script>

${content}

${sinGuia ? "" : `<section id="guia" style="background:#111; padding:60px 0;">
  <div class="wrap" style="max-width:680px; text-align:center;">
    <div class="eyebrow" style="color:#B5B5B5;">Guía gratuita</div>
    <h2 style="color:#fff; font-size:1.6rem; margin:0 0 10px;">📘 Las automatizaciones que usamos en nuestra propia tienda</h2>
    <p style="color:#B5B5B5; margin:0 0 22px;">Los casos de este blog, en una guía PDF con los números de cada uno — y a partir de ahí, un caso nuevo cada semana en tu email. Sin spam.</p>
    <form id="guia-form" style="display:flex; gap:10px; justify-content:center; flex-wrap:wrap;">
      <input type="text" name="website" style="display:none" tabindex="-1" autocomplete="off">
      <input type="email" name="email" required placeholder="tu@email.com" style="flex:1 1 240px; max-width:320px; padding:12px 14px; border-radius:8px; border:1px solid #333; background:#1F1F1F; color:#fff; font-size:1rem;">
      <button type="submit" style="padding:12px 22px; border-radius:8px; border:0; background:#FF8080; color:#111; font-weight:700; font-size:1rem; cursor:pointer;">Quiero la guía</button>
      <div id="guia-status" role="status" aria-live="polite" style="flex-basis:100%; color:#B5B5B5; margin-top:8px; min-height:1.2em;"></div>
    </form>
  </div>
</section>`}

<footer>
  <div class="wrap">
    <img src="/assets/logo.png" alt="Inhumario">
    <div class="divider"></div>
    <p>© <span id="year"></span> Inhumario · Mario Cuadrado · Sonseca, Toledo</p>
    <p class="tagline">Automatizaciones que trabajan por tí</p>
    <p class="footer-links">
      <a href="/">Inicio</a>
      <span>·</span>
      <a href="/blog">Blog</a>
      <span>·</span>
      <a href="/resenas">Respuesta a reseñas con IA</a>
      <span>·</span>
      <a href="/asistentes-virtuales">Para asistentes virtuales</a>
      <span>·</span>
      <a href="https://app.inhumario.com">App móvil para tu tienda</a>
      <span>·</span>
      <a href="https://facturas.inhumario.com">Inhumario Facturas</a>
      <span>·</span>
      <a href="https://www.aromasdete.com" target="_blank" rel="noopener">Aromas de Té</a>
    </p>
  </div>
</footer>

<script>
  document.getElementById('year').textContent = new Date().getFullYear();

  const gForm = document.getElementById('guia-form');
  if (gForm) {
    // Antibots: token con la hora de carga (sin captcha). Si no llegó, se pide otra vez al enviar.
    let gT0 = 0;
    const gPedirFt = () => fetch('/api/ft', { cache: 'no-store' }).then(r => r.json())
      .then(j => { gT0 = Date.now(); return j.t || ''; }).catch(() => '');
    let gFt = gPedirFt();
    gForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const status = document.getElementById('guia-status');
      const data = Object.fromEntries(new FormData(gForm));
      data.origen = new URLSearchParams(location.search).get('de') || 'blog';
      status.textContent = 'Un momento…';
      let ft = await gFt;
      if (!ft) { gFt = gPedirFt(); ft = await gFt; }
      const falta = 3300 - (Date.now() - gT0);
      if (falta > 0) await new Promise(r => setTimeout(r, falta));
      data.ft = ft;
      data.wd = navigator.webdriver ? '1' : '0'; // navegador automatizado
      try {
        const r = await fetch('/api/guia', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        });
        const j = await r.json();
        if (j.ok) {
          status.textContent = j.msg || '✅ ¡Hecho! Revisa tu email: la guía va de camino.';
          gForm.querySelector('[name=email]').value = '';
        } else {
          status.textContent = j.error || 'No se pudo completar el alta.';
        }
      } catch {
        status.textContent = 'Error de conexión. Inténtalo de nuevo.';
      }
    });
  }

  const io = new IntersectionObserver((entries) => {
    entries.forEach(e => {
      if (e.isIntersecting) {
        e.target.classList.add('in');
        io.unobserve(e.target);
      }
    });
  }, { threshold: 0.1, rootMargin: '0px 0px -50px 0px' });
  document.querySelectorAll('.reveal').forEach(el => io.observe(el));
</script>

</body>
</html>`;
}

app.get("/blog", (req, res) => {
  const posts = loadPosts();
  const cards = posts.map((p) => `
      <a class="blog-card reveal" href="/blog/${escapeHtml(p.slug)}">
        <div class="blog-card-meta">${escapeHtml(p.fecha)} · ${p.minutos} min de lectura</div>
        <h2>${escapeHtml(p.title)}</h2>
        <p>${escapeHtml(p.description)}</p>
        <span class="solution-cta">Leer artículo <span class="arr">→</span></span>
      </a>`).join("\n");

  const content = `
<section class="blog-hero dark" style="background:#111;">
  <div class="wrap">
    <div class="eyebrow reveal">Blog</div>
    <h1 class="reveal" style="font-size:clamp(34px,5vw,56px); color:#fff;">Casos reales de automatización.</h1>
    <p class="lead reveal">Cada semana, un caso con nombre y números: el problema, la automatización que lo resuelve y el resultado. Sin humo.</p>
  </div>
</section>
<section style="padding:70px 0;">
  <div class="wrap">
    <div class="blog-list">
      ${posts.length ? cards : '<p style="color:var(--mute);">Todavía no hay artículos publicados. Vuelve pronto.</p>'}
    </div>
  </div>
</section>`;

  res.setHeader("Cache-Control", "no-cache, must-revalidate");
  res.send(pageShell({
    title: "Blog · Inhumario — Casos reales de automatización",
    description: "Casos reales de automatización para e-commerce y pymes: el problema, la solución y los números. Un artículo nuevo cada semana.",
    canonical: "https://www.inhumario.com/blog",
    jsonld: ld({
      "@context": "https://schema.org",
      "@type": "Blog",
      "name": "Blog de Inhumario",
      "url": "https://www.inhumario.com/blog",
      "description": "Casos reales de automatización para e-commerce y pymes.",
      "publisher": PUBLISHER,
      "blogPost": posts.slice(0, 20).map((p) => ({
        "@type": "BlogPosting",
        "headline": p.title,
        "url": `https://www.inhumario.com/blog/${p.slug}`,
        "datePublished": p.date,
      })),
    }),
    content,
  }));
});

app.get("/blog/:slug", (req, res, next) => {
  const posts = loadPosts();
  const post = posts.find((p) => p.slug === req.params.slug.toLowerCase());
  if (!post) {
    // El nombre del fichero lleva fecha y el slug público no: si alguien enlaza
    // /blog/YYYY-MM-DD-slug se le lleva al bueno. Lo demás es un 404 de verdad.
    const slug = req.params.slug.toLowerCase();
    const sinFecha = slug.replace(/^\d{4}-\d{2}-\d{2}-/, "");
    if (sinFecha !== slug && posts.some((p) => p.slug === sinFecha)) return res.redirect(301, `/blog/${sinFecha}`);
    return next();
  }
  const url = `https://www.inhumario.com/blog/${post.slug}`;

  // «Sigue leyendo»: los tres artículos siguientes en antigüedad (dando la vuelta)
  const idx = posts.indexOf(post);
  const otros = [];
  for (let k = 1; k < posts.length && otros.length < 3; k++) otros.push(posts[(idx + k) % posts.length]);
  const relacionados = otros.length ? `
<section style="padding:0 0 80px;">
  <div class="wrap">
    <div class="eyebrow">Sigue leyendo</div>
    <div class="blog-list" style="margin-top:22px;">
${otros.map((p) => `      <a class="blog-card" href="/blog/${escapeHtml(p.slug)}">
        <div class="blog-card-meta">${escapeHtml(p.fecha)} · ${p.minutos} min de lectura</div>
        <h2>${escapeHtml(p.title)}</h2>
        <span class="solution-cta">Leer artículo <span class="arr">→</span></span>
      </a>`).join("\n")}
    </div>
  </div>
</section>` : "";
  const cover = post.cover ? `https://www.inhumario.com${post.cover}` : OG_DEFAULT;

  const content = `
<section class="post-header dark" style="background:#111;">
  <div class="wrap">
    <div class="eyebrow reveal"><a href="/blog" style="color:inherit;">Blog</a> · ${escapeHtml(post.fecha)} · ${post.minutos} min</div>
    <h1 class="reveal" style="font-size:clamp(30px,4.6vw,50px); color:#fff; max-width:20ch;">${escapeHtml(post.title)}</h1>
    ${post.description ? `<p class="lead reveal">${escapeHtml(post.description)}</p>` : ""}
  </div>
</section>
<article class="post-body-section">
  <div class="wrap">
    <div class="post-body">
${post.html}
    </div>
    <div class="post-footer">
      <p>¿Tienes un problema parecido en tu negocio?</p>
      <a class="btn btn-dark" href="/#contacto">Cuéntamelo y te paso propuesta <span class="arr">→</span></a>
      <p class="post-back"><a href="/blog">← Volver al blog</a></p>
    </div>
  </div>
</article>${relacionados}`;

  res.setHeader("Cache-Control", "no-cache, must-revalidate");
  res.send(pageShell({
    title: `${post.title} · Inhumario`,
    description: post.metaDescription || post.description || post.title,
    canonical: url,
    ogImage: cover,
    ogType: "article",
    extraHead: `<meta property="article:published_time" content="${post.date}">\n<meta property="article:author" content="Mario Cuadrado">`,
    jsonld: ld({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "BlogPosting",
          "headline": post.title,
          "description": metaDesc(post.metaDescription || post.description),
          "datePublished": post.date,
          "dateModified": post.updated || post.date,
          "inLanguage": "es",
          "url": url,
          "mainEntityOfPage": url,
          "image": cover,
          "author": { "@type": "Person", "name": "Mario Cuadrado", "url": "https://www.inhumario.com/#mario", "jobTitle": "Fundador de Inhumario" },
          "publisher": PUBLISHER,
        },
        {
          "@type": "BreadcrumbList",
          "itemListElement": [
            { "@type": "ListItem", "position": 1, "name": "Inhumario", "item": "https://www.inhumario.com/" },
            { "@type": "ListItem", "position": 2, "name": "Blog", "item": "https://www.inhumario.com/blog" },
            { "@type": "ListItem", "position": 3, "name": post.title, "item": url },
          ],
        },
      ],
    }),
    content,
  }));
});

// Sitemap dinámico: páginas fijas + artículos del blog
app.get("/sitemap.xml", (req, res) => {
  const fijas = [
    { loc: "https://www.inhumario.com/", changefreq: "weekly", priority: "1.0" },
    { loc: "https://www.inhumario.com/resenas", changefreq: "monthly", priority: "0.9" },
    { loc: "https://www.inhumario.com/asistentes-virtuales", changefreq: "monthly", priority: "0.9" },
    { loc: "https://www.inhumario.com/blog", changefreq: "weekly", priority: "0.9" },
  ];
  const urls = fijas.map((u) => `  <url>
    <loc>${u.loc}</loc>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`);
  for (const p of loadPosts()) {
    urls.push(`  <url>
    <loc>https://www.inhumario.com/blog/${escapeHtml(p.slug)}</loc>
    <lastmod>${p.updated || p.date}</lastmod>
    <changefreq>yearly</changefreq>
    <priority>0.7</priority>
  </url>`);
  }
  res.type("application/xml");
  res.setHeader("Cache-Control", "no-cache, must-revalidate");
  res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`);
});

// Landing de respuesta a reseñas con IA (/reseñas redirige aquí desde el middleware SEO)
app.get("/resenas", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "resenas.html"));
});

// /asistentes redirige aquí desde el middleware SEO
app.get("/asistentes-virtuales", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "asistentes-virtuales.html"));
});

// 404 real. Antes cualquier URL inventada devolvía la home con 200 (soft 404):
// Google lo trata como contenido duplicado y los checks de despliegue no distinguían.
app.use((req, res) => {
  res.status(404);
  if (req.method !== "GET" || /\.[a-z0-9]{2,5}$/i.test(req.path)) return res.type("txt").send("404 — no encontrado");
  const content = `
<section class="blog-hero dark" style="background:#111;">
  <div class="wrap">
    <div class="eyebrow">Error 404</div>
    <h1 style="font-size:clamp(34px,5vw,56px); color:#fff;">Esta página no existe.</h1>
    <p class="lead">Puede que el enlace esté mal escrito o que la página se haya movido.</p>
  </div>
</section>
<section style="padding:70px 0;">
  <div class="wrap">
    <div class="blog-list">
      <a class="blog-card" href="/"><h2>Ir al inicio</h2><p>Qué hago por tu negocio: apps, automatizaciones e IA.</p><span class="solution-cta">Inicio <span class="arr">→</span></span></a>
      <a class="blog-card" href="/blog"><h2>Blog</h2><p>Casos reales de automatización, con números.</p><span class="solution-cta">Leer el blog <span class="arr">→</span></span></a>
      <a class="blog-card" href="/resenas"><h2>Respuesta a reseñas con IA</h2><p>La app que responde tus reseñas de Google y Trusted Shops en tu tono.</p><span class="solution-cta">Ver cómo funciona <span class="arr">→</span></span></a>
    </div>
  </div>
</section>`;
  res.setHeader("Cache-Control", "no-cache, must-revalidate");
  res.send(pageShell({
    title: "Página no encontrada · Inhumario",
    description: "La página que buscas no existe en inhumario.com.",
    robots: "noindex",
    content,
  }));
});

app.listen(PORT, () => {
  console.log(`[inhumario-app-landing] escuchando en :${PORT}`);
});
