const express = require("express");

const app = express();

// Railway pone un proxy adelante: así req.ip es la IP real del visitante.
app.set("trust proxy", 1);

// ───────── Contacto: el formulario llega por mail vía Cloudflare Email Sending ─────────
// Variables de entorno (se cargan en Railway, nunca en el código):
//   CLOUDFLARE_ACCOUNT_ID   ID de la cuenta de Cloudflare
//   CLOUDFLARE_EMAIL_TOKEN  API token con permiso "Email Sending Write"
//   CONTACT_TO              casilla que recibe las consultas
//   CONTACT_FROM            remitente, de un dominio habilitado en Email Sending
const CONTACT_TO = process.env.CONTACT_TO || "lopeznietomaximiliano@gmail.com";
const CONTACT_FROM = process.env.CONTACT_FROM || "contacto@maxsoftware.com.ar";

const SERVICIOS = [
  "Desarrollo de Software",
  "Mejora de Procesos",
  "Automatización de Circuitos",
  "Agentes y Automatización con IA",
  "Consultoría General",
];

const esc = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const campo = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const unaLinea = (v, max) => campo(v, max).replace(/[\r\n\t]+/g, " ");

// Límite simple en memoria: 5 envíos cada 10 minutos por IP.
const VENTANA_MS = 10 * 60 * 1000;
const MAX_ENVIOS = 5;
const envios = new Map();
function superaLimite(ip) {
  const ahora = Date.now();
  const recientes = (envios.get(ip) || []).filter((t) => ahora - t < VENTANA_MS);
  if (recientes.length >= MAX_ENVIOS) {
    envios.set(ip, recientes);
    return true;
  }
  recientes.push(ahora);
  envios.set(ip, recientes);
  return false;
}
setInterval(() => {
  const ahora = Date.now();
  for (const [ip, ts] of envios) if (ts.every((t) => ahora - t >= VENTANA_MS)) envios.delete(ip);
}, VENTANA_MS).unref();

app.post("/api/contact", express.json({ limit: "20kb" }), async (req, res) => {
  const b = req.body || {};

  // Campo trampa: las personas no lo ven; si viene con algo, es un bot. Se responde ok y no se envía nada.
  if (campo(b.website, 200)) return res.json({ ok: true });

  const nombre = unaLinea(b.nombre, 100);
  const email = unaLinea(b.email, 160);
  const empresa = unaLinea(b.empresa, 120);
  const telefono = unaLinea(b.telefono, 40);
  const servicio = SERVICIOS.includes(b.servicio) ? b.servicio : "Consultoría General";
  const mensaje = campo(b.mensaje, 4000);

  const errores = {};
  if (nombre.length < 2) errores.nombre = "Decinos tu nombre.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errores.email = "Revisá el email, así podemos responderte.";
  if (mensaje.length < 10) errores.mensaje = "Contanos un poco más (al menos 10 caracteres).";
  if (Object.keys(errores).length) return res.status(400).json({ ok: false, errores });

  if (superaLimite(req.ip)) {
    return res.status(429).json({ ok: false, error: "Recibimos varios mensajes seguidos. Probá de nuevo en unos minutos." });
  }

  const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_EMAIL_TOKEN } = process.env;
  if (!CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_EMAIL_TOKEN) {
    console.error("Contacto: faltan CLOUDFLARE_ACCOUNT_ID o CLOUDFLARE_EMAIL_TOKEN");
    return res.status(503).json({ ok: false, error: "El formulario no está disponible en este momento." });
  }

  const filas = [
    ["Nombre", nombre],
    ["Email", email],
    ["Empresa", empresa || "—"],
    ["Teléfono", telefono || "—"],
    ["Servicio", servicio],
  ];
  const text =
    filas.map(([k, v]) => `${k}: ${v}`).join("\n") + `\n\nMensaje:\n${mensaje}\n\n— Enviado desde el formulario de maxsoftware.com.ar`;
  const html =
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#14171c;max-width:600px">` +
    `<h2 style="font-size:19px;margin:0 0 16px">Nueva consulta desde la web</h2>` +
    `<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%">` +
    filas
      .map(
        ([k, v]) =>
          `<tr><td style="padding:8px 14px 8px 0;color:#5a5e67;width:90px;vertical-align:top;border-bottom:1px solid #e2e0d7">${k}</td>` +
          `<td style="padding:8px 0;font-weight:bold;border-bottom:1px solid #e2e0d7">${esc(v)}</td></tr>`
      )
      .join("") +
    `</table>` +
    `<p style="color:#5a5e67;margin:22px 0 6px">Mensaje</p>` +
    `<p style="margin:0;white-space:pre-wrap;line-height:1.55">${esc(mensaje)}</p>` +
    `<p style="color:#9a9ca1;font-size:13px;margin-top:26px">Respondé este correo para escribirle directamente a ${esc(nombre)}.</p>` +
    `</div>`;

  try {
    const r = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/email/sending/send`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${CLOUDFLARE_EMAIL_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: { address: CONTACT_FROM, name: "Web MaxSoftware" },
          to: [CONTACT_TO],
          reply_to: email,
          subject: `Nueva consulta de ${nombre} · ${servicio}`,
          text,
          html,
        }),
        signal: AbortSignal.timeout(15000),
      }
    );
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || !data.success) {
      console.error("Contacto: Cloudflare rechazó el envío", r.status, JSON.stringify(data && data.errors));
      return res.status(502).json({ ok: false, error: "No pudimos enviar el mensaje. Probá de nuevo o escribinos por email." });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error("Contacto: error al llamar a Cloudflare:", err.message);
    return res.status(502).json({ ok: false, error: "No pudimos enviar el mensaje. Probá de nuevo o escribinos por email." });
  }
});

// JSON mal formado o demasiado grande en /api
app.use("/api", (err, req, res, next) => {
  res.status(400).json({ ok: false, error: "No pudimos leer el formulario." });
});

// ───────── Sitio estático ─────────
// Solo los archivos públicos del sitio (no el código del servidor ni package.json).
const PUBLICOS = new Set(["/", "/index.html", "/logo.png", "/favicon.png"]);
app.use((req, res, next) => (PUBLICOS.has(req.path) ? next() : res.status(404).send("No encontrado")));
app.use(express.static(__dirname));

if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => {
    console.log("Servidor corriendo en puerto " + port);
  });
}

module.exports = app;
