// Vault-ready email for Legit (free sweep — audit break #14: Legit had NO
// mailer of any kind; closing the tab lost the vault forever). Sends via the
// Cloudflare email-sending API with the scoped CF_EMAIL_API_TOKEN secret
// (Email Sending Write). Deduped per session+kind in legit_email_sends.

const EMAIL_API = "https://api.cloudflare.com/client/v4/accounts";
const ACCOUNT_ID = "621600637337cc1c9ecb7095508bc732";

export async function sendVaultReadyEmail(env, { email, session_id, access_token }) {
  const db = env.LEGIT_DB;
  const dedupe = `vault-ready:${session_id}`;
  const existing = await db.prepare(
    "SELECT id FROM legit_email_sends WHERE dedupe_key = ?"
  ).bind(dedupe).first();
  if (existing) return { ok: true, status: "deduped" };

  const link = `https://legit.mehyar.us/?token=${encodeURIComponent(access_token)}&paid=1`;
  const text = [
    "Your Legit documents are ready.",
    "",
    "Your Articles of Organization, Operating Agreement, EIN walkthrough and bank-account checklist are in your vault:",
    link,
    "",
    "That link signs you back into your vault — your documents stay re-downloadable any time. Bookmark it.",
    "",
    "Legit is document-preparation software, not a law firm, and this is not legal advice.",
    "",
    "— Legit (MehyarSoft LLC)",
    "Don't want these emails? Reply and say stop, or email info@mehyar.us.",
  ].join("\n");
  const html = `<p>Your Legit documents are ready.</p>
<p>Your Articles of Organization, Operating Agreement, EIN walkthrough and bank-account checklist are in your vault:</p>
<p><a href="${link}">Open your document vault</a></p>
<p>That link signs you back into your vault — your documents stay re-downloadable any time. Bookmark it.</p>
<p><small>Legit is document-preparation software, not a law firm, and this is not legal advice.<br>
— Legit (MehyarSoft LLC) · Don't want these emails? Reply and say stop, or email info@mehyar.us.</small></p>`;

  const apiToken = env.CF_EMAIL_API_TOKEN || null;
  if (!apiToken) {
    await db.prepare(
      "INSERT OR IGNORE INTO legit_email_sends (email, kind, dedupe_key, status) VALUES (?, 'vault-ready', ?, 'not_configured')"
    ).bind(email, dedupe).run();
    return { ok: false, status: "not_configured" };
  }
  const response = await fetch(`${EMAIL_API}/${ACCOUNT_ID}/email/sending/send`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + apiToken },
    body: JSON.stringify({
      to: email,
      from: { address: "team@mehyar.us", name: "Legit" },
      reply_to: "info@mehyar.us",
      subject: "Your Legit documents are ready — vault link inside",
      text, html,
    }),
  });
  const payload = await response.json().catch(() => ({}));
  const ok = response.ok && payload?.success !== false;
  const queued = Array.isArray(payload?.result?.queued) ? payload.result.queued : [];
  const delivered = Array.isArray(payload?.result?.delivered) ? payload.result.delivered : [];
  const status = ok ? (delivered.length ? "delivered" : queued.length ? "queued" : "accepted") : `cloudflare_email_${response.status}`;
  await db.prepare(
    "INSERT OR IGNORE INTO legit_email_sends (email, kind, dedupe_key, status) VALUES (?, 'vault-ready', ?, ?)"
  ).bind(email, dedupe, status).run();
  return { ok, status };
}
