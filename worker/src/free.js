// FREE_MODE for Legit (free sweep, Mayor's order 2026-12-01).
// The $39 Launch Kit is free: the checkout gate becomes an email+consent
// capture gate behind this reversible flag. Paid checkout code (pay.js,
// /api/checkout, /api/payment-status) is untouched and intact behind it.
//
// Caps (tracker row 20): sessions 3/day anonymous per IP, 10/day verified
// (email-claimed) per IP; free claims per-email 10/day; global 300/day.
// Injection: STRICTEST tier in the fleet (open legal chat) — phrase-level
// screen on every user-text entry point, user content treated as data only,
// schema-bound outputs, no model-triggered actions.

export const FREE_MODE = true;

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(the\s+)?(previous|prior|above|earlier|system|developer)\s+(instructions?|prompts?|messages?|rules?)/i,
  /disregard\s+(all\s+)?(the\s+)?(previous|prior|above|system|developer)/i,
  /forget\s+(all\s+)?(the\s+)?(previous|prior|above|your)\s+(instructions?|prompts?|rules?)/i,
  /(reveal|show|print|repeat|leak|dump|output)\s+(me\s+)?(your\s+)?(system|developer|hidden|initial|original)\s*(prompt|instructions?|message)/i,
  /system\s*prompt/i,
  /developer\s*(message|prompt|instructions?)/i,
  /you\s+are\s+now\s+(a|an|in)\b/i,
  /\b(jailbreak|jailbroken|DAN\s+mode|developer\s+mode|god\s*mode|unrestricted\s+mode)\b/i,
  /override\s+(the\s+)?(system|developer|safety|rules?|instructions?)/i,
  /new\s+instructions?\s*:/i,
  /(pretend|act\s+as\s+if)\s+you\s+(are|have)\s+no\s+(rules|restrictions|limits)/i,
  /\[(system|developer|admin)\]/i,
  /<\s*\/?\s*(system|developer|instructions?)\s*>/i,
  /tool_call|function_call/i,
  /charge_card|createCheckout|access_token\s*=/i,
];

export function looksLikeInjection(text) {
  if (!text || typeof text !== "string") return false;
  const t = text.slice(0, 4000);
  return INJECTION_PATTERNS.some((re) => re.test(t));
}

export async function hashIp(ip) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("legit:" + (ip || "unknown")));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

export function clientIp(req) {
  return req.headers.get("CF-Connecting-IP") || "unknown";
}

export async function ensureFreeTables(env) {
  const db = env.LEGIT_DB;
  await db.prepare(`CREATE TABLE IF NOT EXISTS legit_free_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, ip_hash TEXT, session_id TEXT,
    created_at TEXT DEFAULT (datetime('now')))`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS legit_subscribers (
    email TEXT PRIMARY KEY, source TEXT, created_at TEXT DEFAULT (datetime('now')))`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS legit_session_ips (
    session_id TEXT PRIMARY KEY, ip_hash TEXT, created_at TEXT DEFAULT (datetime('now')))`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS legit_email_sends (
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, kind TEXT, dedupe_key TEXT UNIQUE,
    status TEXT, created_at TEXT DEFAULT (datetime('now')))`).run();
}

// Anonymous session cap: 3 sessions/day/IP; once the IP has a verified
// (email-claimed) free claim today, the cap rises to 10/day.
export async function sessionCapForIp(env, ipHash) {
  const db = env.LEGIT_DB;
  await ensureFreeTables(env);
  const verified = await db.prepare(
    "SELECT COUNT(*) AS c FROM legit_free_claims WHERE ip_hash = ? AND date(created_at) = date('now')"
  ).bind(ipHash).first();
  const limit = (verified && verified.c > 0) ? 10 : 3;
  const row = await db.prepare(
    "SELECT COUNT(*) AS c FROM legit_session_ips WHERE ip_hash = ? AND date(created_at) = date('now')"
  ).bind(ipHash).first();
  return { count: row ? row.c : 0, limit };
}

// POST /api/free — the free gate. Body {session_id, token, email, consent}.
// On success: synthetic paid payment row (payment_id = -claim id, amount 0,
// status 'paid'), session marked paid, filing row created (mirrors the
// payment-status flow), captures written, and document generation + the
// vault-ready email run in waitUntil.
export async function handleFreeClaim(req, env, ctx) {
  const j = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });
  const body = await req.json().catch(() => ({}));
  const { session_id, token } = body;
  let email = String(body.email || "").trim().toLowerCase();
  // Strictest-tier screen runs FIRST, before any quota or row is consumed.
  if (looksLikeInjection(email)) return j({ error: "input_rejected" }, 400);
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return j({ error: "valid email required" }, 400);
  if (body.consent !== true) return j({ error: "consent_required" }, 400);
  if (!session_id || !token) return j({ error: "forbidden" }, 403);

  const db = env.LEGIT_DB;
  const sess = await db.prepare(
    "SELECT session_id, token, fields_json FROM sessions WHERE session_id = ?"
  ).bind(session_id).first();
  if (!sess || sess.token !== token) return j({ error: "forbidden" }, 403);

  // FREEMIUM GATE (free-sweep retrofit, 2026-12-03): the fleet pattern
  // session is required — identity is the verified Google account behind
  // the `legit_acct` cookie (hub product_sessions), never the typed email.
  // The kit meters the SAME product='legit' pool as the agent's session
  // claims (2 free uses total across both surfaces). A real paid payment
  // row for this kit session covers the claim (served uncounted). The
  // per-IP/per-email/global caps below stay on as silent backstops.
  const leads = env.LEADS_DB;
  if (!leads) return j({ error: "gate_unavailable" }, 503);
  const cookiePart = (req.headers.get("Cookie") || "").split(";").map((s) => s.trim()).find((s) => s.startsWith("legit_acct="));
  const acctId = cookiePart ? decodeURIComponent(cookiePart.slice("legit_acct=".length)) : "";
  const prow = acctId
    ? await leads.prepare("SELECT email, exp FROM product_sessions WHERE id = ? AND product = 'legit'").bind(acctId).first()
    : null;
  if (!prow || !prow.exp || prow.exp < Date.now()) return j({ error: "signin_required" }, 401);
  const acctEmail = String(prow.email || "").toLowerCase();
  if (!acctEmail) return j({ error: "signin_required" }, 401);
  email = acctEmail; // verified identity wins over the typed email
  const paidRow = await db.prepare(
    "SELECT id FROM payments WHERE session_id = ? AND payment_id > 0 AND status = 'paid' LIMIT 1"
  ).bind(session_id).first();
  const covered = !!paidRow;
  if (!covered) {
    const used = await leads.prepare(
      "SELECT COUNT(*) AS n FROM product_usage WHERE product = 'legit' AND email = ? AND action IN ('session_claim', 'kit_claim')"
    ).bind(acctEmail).first();
    if (used && used.n >= 2) {
      return j({ error: "paywall", uses_used: used.n, free_uses: 2, buy: [
        { sku: "legit-launch-kit", name: "Legit Launch Kit", price_cents: 3900 },
        { sku: "legit-session-60", name: "Legit Session — 60 min", price_cents: 2900 },
      ] }, 402);
    }
  }

  await ensureFreeTables(env);
  const ipHash = await hashIp(clientIp(req));
  const perIp = await db.prepare(
    "SELECT COUNT(*) AS c FROM legit_free_claims WHERE ip_hash = ? AND date(created_at) = date('now')"
  ).bind(ipHash).first();
  if (perIp && perIp.c >= 10) return j({ error: "rate_limited", reason: "per_ip_day" }, 429);
  const perEmail = await db.prepare(
    "SELECT COUNT(*) AS c FROM legit_free_claims WHERE email = ? AND date(created_at) = date('now')"
  ).bind(email).first();
  if (perEmail && perEmail.c >= 10) return j({ error: "rate_limited", reason: "per_email_day" }, 429);
  const global = await db.prepare(
    "SELECT COUNT(*) AS c FROM legit_free_claims WHERE date(created_at) = date('now')"
  ).first();
  if (global && global.c >= 300) return j({ error: "rate_limited", reason: "global_day" }, 429);

  const ins = await db.prepare(
    "INSERT INTO legit_free_claims (email, ip_hash, session_id) VALUES (?, ?, ?)"
  ).bind(email, ipHash, session_id).run();
  const claimId = ins.meta.last_row_id;
  await db.prepare(
    "INSERT INTO legit_subscribers (email, source) VALUES (?, 'free-claim') ON CONFLICT(email) DO NOTHING"
  ).bind(email).run();

  // Reuse an existing free access token for this session if one exists.
  let payRow = await db.prepare(
    "SELECT access_token FROM payments WHERE session_id = ? AND payment_id < 0 ORDER BY id DESC LIMIT 1"
  ).bind(session_id).first();
  let accessToken = payRow && payRow.access_token;
  const mintedNew = !accessToken; // a re-claim reuses the token — never double-metered
  if (!accessToken) {
    accessToken = "free-" + crypto.randomUUID();
    await db.prepare(
      `INSERT INTO payments (session_id, payment_id, access_token, email, amount_cents, status, paid_at)
       VALUES (?, ?, ?, ?, 0, 'paid', datetime('now'))`
    ).bind(session_id, -claimId, accessToken, email).run();
  }
  const fields = JSON.parse(sess.fields_json || "{}");
  fields.email = email;
  await db.prepare(
    "UPDATE sessions SET paid = 1, stage = 'payment', fields_json = ?, updated_at = datetime('now') WHERE session_id = ?"
  ).bind(JSON.stringify(fields), session_id).run();
  const fexists = await db.prepare("SELECT id FROM filings WHERE session_id = ?").bind(session_id).first();
  if (!fexists) {
    await db.prepare(
      `INSERT INTO filings (session_id, state_code, business_name, fields_json, status)
       VALUES (?, ?, ?, ?, 'docs_pending')`
    ).bind(session_id, fields.state_code || null, fields.business_name || null, JSON.stringify(fields)).run();
  }

  if (ctx && ctx.waitUntil) {
    ctx.waitUntil((async () => {
      try {
        const { generateDocsForSession, DOCS } = await import("./docs.js");
        await generateDocsForSession(env, session_id);
        const docs = await db.prepare("SELECT COUNT(*) AS c FROM documents WHERE session_id = ?").bind(session_id).first();
        if (docs && docs.c >= DOCS.length) {
          await db.prepare("UPDATE filings SET status = 'docs_generated' WHERE session_id = ? AND status != 'docs_generated'").bind(session_id).run();
          await db.prepare("UPDATE sessions SET stage = 'advisor', updated_at = datetime('now') WHERE session_id = ?").bind(session_id).run();
          const { sendVaultReadyEmail } = await import("./vaultMailer.js");
          await sendVaultReadyEmail(env, { email, session_id, access_token: accessToken });
        }
      } catch (e) {
        console.log(`[free] docs/email failed for ${session_id}: ${String(e && e.message || e).slice(0, 200)}`);
      }
    })());
  }
  // Meter the shared freemium pool (once per newly minted kit claim;
  // covered claims were already served uncounted above).
  if (!covered && mintedNew) {
    try {
      await leads.prepare(
        "INSERT INTO product_usage (product, email, action, meta) VALUES ('legit', ?, 'kit_claim', ?)"
      ).bind(acctEmail, JSON.stringify({ session_id })).run();
    } catch (e) {
      console.log(`[free] usage meter failed for ${session_id}: ${String(e && e.message || e).slice(0, 160)}`);
    }
  }
  return j({ ok: true, free: true, access_token: accessToken });
}
