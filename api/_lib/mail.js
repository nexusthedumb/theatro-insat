// Confirmation e-mail, sent through Brevo or Resend (plain HTTPS, no npm package).
//
// Environment variables (Vercel → Settings → Environment Variables):
//   BREVO_API_KEY     Brevo (brevo.com, free: 300 e-mails/day). The sender address must be
//                     verified in Brevo → Senders (a Gmail address works).
//   or RESEND_API_KEY Resend (resend.com). Needs a verified domain for the sender.
//   MAIL_FROM         sender address, e.g. theatro.insat@gmail.com
//   MAIL_FROM_NAME    optional, default "Theatro INSAT"
//   MAIL_REPLY_TO     optional reply-to address

const V = require("../../js/venue.js");

const FROM = (process.env.MAIL_FROM || "").trim();
const FROM_NAME = (process.env.MAIL_FROM_NAME || "Theatro INSAT").trim();
const REPLY_TO = (process.env.MAIL_REPLY_TO || "").trim();
const BREVO_KEY = (process.env.BREVO_API_KEY || "").trim();
const RESEND_KEY = (process.env.RESEND_API_KEY || "").trim();

function mailConfigured() {
  return !!(FROM && (BREVO_KEY || RESEND_KEY));
}

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const dt = (n) => `${String(Math.round(Number(n) * 1000) / 1000).replace(".", ",")} DT`;

function buildConfirmation(r) {
  const ev = r.event || {};
  const when = [ev.day, ev.time].filter(Boolean).join(" à ") || ev.date || "";
  const subject = `Réservation confirmée ${r.ref} — ${ev.title || "Theatro INSAT"}`;

  const rows = r.seats.map(s => `
        <tr>
          <td style="padding:8px 10px;border-bottom:1px solid #eee;font-weight:700;">${esc(s.label)}</td>
          <td style="padding:8px 10px;border-bottom:1px solid #eee;">Rangée ${esc(s.row)} · Place ${esc(s.number)}</td>
          <td style="padding:8px 10px;border-bottom:1px solid #eee;">${esc(s.section)}</td>
          <td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:right;white-space:nowrap;">${dt(s.price)}</td>
        </tr>`).join("");

  const html = `<!DOCTYPE html>
<html lang="fr"><head><meta charset="UTF-8"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f4efe9;font-family:Arial,Helvetica,sans-serif;color:#1f1410;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4efe9;padding:24px 0;">
    <tr><td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden;">
        <tr><td style="background:#140c0a;padding:22px 28px;color:#ffe2a8;font-size:20px;font-weight:800;letter-spacing:3px;">THEATRO <span style="color:#ffb55a;">INSAT</span></td></tr>
        <tr><td style="padding:28px;">
          <p style="margin:0 0 6px;font-size:13px;color:#16a34a;font-weight:700;text-transform:uppercase;letter-spacing:1px;">✔ Paiement validé</p>
          <h1 style="margin:0 0 16px;font-size:24px;">Votre réservation est confirmée</h1>
          <p style="margin:0 0 16px;font-size:15px;line-height:1.55;">Bonjour <strong>${esc(r.name)}</strong>,<br>
          nous avons bien reçu et vérifié votre paiement D17. Votre réservation est <strong>confirmée</strong>.</p>

          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fff8ec;border:1px solid #f3d9a8;border-radius:10px;margin:0 0 20px;">
            <tr><td style="padding:14px 16px;font-size:14px;line-height:1.7;">
              <strong>Référence :</strong> <span style="font-size:17px;font-weight:800;letter-spacing:1px;">${esc(r.ref)}</span><br>
              <strong>Nom :</strong> ${esc(r.name)}<br>
              <strong>Spectacle :</strong> ${esc(ev.title || "")}<br>
              <strong>Date et heure :</strong> ${esc(when)}<br>
              <strong>Lieu :</strong> ${esc(V.VENUE_INFO.name)} — ${esc(V.VENUE_INFO.address)}<br>
              <strong>Montant payé :</strong> ${dt(r.amount)}
            </td></tr>
          </table>

          <h2 style="margin:0 0 8px;font-size:16px;">Vos places (${r.seats.length})</h2>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;border-collapse:collapse;margin:0 0 8px;">
            <tr style="background:#f7f2ee;">
              <th align="left" style="padding:8px 10px;">Place</th><th align="left" style="padding:8px 10px;">Rangée / n°</th>
              <th align="left" style="padding:8px 10px;">Zone</th><th align="right" style="padding:8px 10px;">Prix</th>
            </tr>${rows}
            <tr><td colspan="3" style="padding:10px;font-weight:800;text-align:right;">Total payé</td><td style="padding:10px;font-weight:800;text-align:right;white-space:nowrap;">${dt(r.amount)}</td></tr>
          </table>

          <p style="margin:18px 0 0;font-size:14px;line-height:1.6;color:#4a3b33;">
            Présentez cet e-mail (ou simplement votre référence <strong>${esc(r.ref)}</strong>) à l’entrée.<br>
            ${esc(V.VENUE_INFO.doors)}.
          </p>
          <p style="margin:18px 0 0;font-size:14px;">À très bientôt dans la salle !<br><strong>Le club Theatro INSAT</strong></p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

  const text = [
    `Bonjour ${r.name},`,
    ``,
    `Votre paiement D17 a été validé : votre réservation est CONFIRMÉE.`,
    ``,
    `Référence : ${r.ref}`,
    `Nom : ${r.name}`,
    `Spectacle : ${ev.title || ""}`,
    `Date et heure : ${when}`,
    `Lieu : ${V.VENUE_INFO.name} — ${V.VENUE_INFO.address}`,
    ``,
    `Places (${r.seats.length}) :`,
    ...r.seats.map(s => `  - ${s.label} : rangée ${s.row}, place ${s.number}, ${s.section} — ${dt(s.price)}`),
    ``,
    `Montant total payé : ${dt(r.amount)}`,
    ``,
    `Présentez cet e-mail ou votre référence à l'entrée. ${V.VENUE_INFO.doors}.`,
    ``,
    `Le club Theatro INSAT`
  ].join("\n");

  return { subject, html, text };
}

async function sendMail({ to, toName, subject, html, text }) {
  if (!mailConfigured()) return { ok: false, error: "mail_not_configured" };
  try {
    let r;
    if (BREVO_KEY) {
      r = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST", signal: AbortSignal.timeout(8000),
        headers: { "api-key": BREVO_KEY, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          sender: { name: FROM_NAME, email: FROM },
          to: [{ email: to, name: toName || to }],
          ...(REPLY_TO ? { replyTo: { email: REPLY_TO } } : {}),
          subject, htmlContent: html, textContent: text
        })
      });
    } else {
      r = await fetch("https://api.resend.com/emails", {
        method: "POST", signal: AbortSignal.timeout(8000),
        headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: `${FROM_NAME} <${FROM}>`, to: [to], subject, html, text,
          ...(REPLY_TO ? { reply_to: REPLY_TO } : {})
        })
      });
    }
    if (r.ok) return { ok: true };
    const body = await r.text().catch(() => "");
    console.error("mail error", r.status, body);
    return { ok: false, error: `HTTP ${r.status}: ${body.slice(0, 200)}` };
  } catch (e) {
    console.error("mail error", e);
    return { ok: false, error: String(e && e.message || e).slice(0, 200) };
  }
}

async function sendConfirmation(r) {
  const m = buildConfirmation(r);
  return sendMail({ to: r.email, toName: r.name, ...m });
}

module.exports = { mailConfigured, buildConfirmation, sendConfirmation };
