// Profile claim endpoint. Every action needs the caller's Supabase access token
// (Authorization: Bearer ...), so a claim is always tied to a real account.
// Owners can use any email for their account; proof of ownership comes from
// one of two paths:
//
//   method "email"  -> we email a 6-digit code to an address at the business's
//                      website domain, or to the email shown on the listing.
//                      Entering the code approves the claim instantly.
//   method "manual" -> for everyone else (personal email, no website, no access
//                      to the listed inbox). The claim waits in /admin; an admin
//                      calls the number on the listing and approves or rejects.
//
// If email can't be sent (Resend not configured, or the business is already
// claimed by someone else) the request falls back to manual review, so every
// claimant ends up somewhere a person can approve them.
//
// POST JSON { action, ... }:
//   start  { business_id, method, email?, name, role, phone, note?, cf-turnstile-response? }
//   verify { claim_id, code }
//   mine   {}  -> the caller's claims with business name/slug and status
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (required)
//      RESEND_API_KEY, EMAIL_FROM (code emails + notices)
//      ADMIN_ALLOWED_EMAILS (first entry gets review notices)
//      ZAPIER_WEBHOOK_URL, TURNSTILE_SECRET_KEY (optional)

import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { FREE_EMAIL_DOMAINS } from "./lib/freeEmailDomains.mjs";

const CODE_TTL_MS = 15 * 60 * 1000;
const REVIEW_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_CLAIMS_PER_HOUR = 5;
const ROLES = new Set(["owner", "manager", "employee", "other"]);

// Website hosts shared by many businesses. An email at one of these proves
// nothing about a specific company, so they never count as a domain match.
const SHARED_HOSTS = new Set([
  "facebook.com", "instagram.com", "yelp.com", "google.com", "linkedin.com",
  "nextdoor.com", "angi.com", "homeadvisor.com", "thumbtack.com", "houzz.com",
  "bbb.org", "linktr.ee", "x.com", "twitter.com", "tiktok.com", "youtube.com",
]);

const clean = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const SUPABASE_URL = () => process.env.SUPABASE_URL;
const SERVICE_ROLE = () => process.env.SUPABASE_SERVICE_ROLE_KEY;

// Service-role REST call. Returns parsed JSON (or null for empty bodies).
async function db(path, { method = "GET", body, prefer } = {}) {
  const res = await fetch(`${SUPABASE_URL()}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SERVICE_ROLE(),
      Authorization: `Bearer ${SERVICE_ROLE()}`,
      "Content-Type": "application/json",
      ...(prefer ? { Prefer: prefer } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${method} ${path} -> ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function currentUser(req) {
  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) return null;
  const res = await fetch(`${SUPABASE_URL()}/auth/v1/user`, {
    headers: { apikey: SERVICE_ROLE(), Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const user = await res.json();
  return user?.id ? user : null;
}

async function verifyTurnstile(token, ip) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true; // not configured: skip
  if (!token) return false;
  try {
    const res = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          secret,
          response: token,
          ...(ip ? { remoteip: ip } : {}),
        }),
      },
    );
    const out = await res.json();
    return Boolean(out.success);
  } catch (err) {
    console.error("Turnstile verify failed:", err);
    return false;
  }
}

function websiteHost(website) {
  if (!website) return "";
  try {
    const url = new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`);
    return url.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

// Which addresses may receive a verification code for this business?
// - the exact email shown on the listing (any provider), or
// - an address at the business's own website domain (or a subdomain of it).
function emailMatchesBusiness(email, business) {
  const listed = (business.email || "").trim().toLowerCase();
  if (listed && email === listed) return "listing";
  const domain = (email.split("@")[1] || "").toLowerCase();
  const host = websiteHost(business.website);
  if (!domain || !host || FREE_EMAIL_DOMAINS.has(domain) || SHARED_HOSTS.has(host)) {
    return null;
  }
  return domain === host || domain.endsWith(`.${host}`) ? "domain" : null;
}

const hashCode = (claimId, code) =>
  createHmac("sha256", SERVICE_ROLE()).update(`${claimId}:${code}`).digest("hex");

function emailConfigured() {
  return Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
}

async function sendEmail(to, subject, text) {
  if (!emailConfigured() || !to) return false;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: process.env.EMAIL_FROM, to, subject, text }),
    });
    if (!res.ok) console.error("Resend send failed:", res.status, await res.text());
    return res.ok;
  } catch (err) {
    console.error("Resend send failed:", err);
    return false;
  }
}

async function notifyAdmin(subject, text) {
  const to = (process.env.ADMIN_ALLOWED_EMAILS || "").split(",")[0]?.trim();
  await sendEmail(to, subject, text);
}

async function notifyZapier(payload) {
  const url = process.env.ZAPIER_WEBHOOK_URL;
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error("Zapier notify failed (non-fatal):", err);
  }
}

async function loadBusiness(id) {
  const rows = await db(
    `businesses?id=eq.${encodeURIComponent(id)}&select=id,name,slug,website,email,phone,claimable,claimed_by`,
  );
  return Array.isArray(rows) ? rows[0] : null;
}

// Queue a claim for an admin to confirm by phone.
async function startManual(user, business, details, reason) {
  const record = {
    business_id: business.id,
    user_id: user.id,
    email: (user.email || "").toLowerCase(),
    token: crypto.randomUUID(),
    method: "manual",
    status: "pending_review",
    domain_matched: false,
    claimant_name: details.name,
    claimant_role: details.role,
    claimant_phone: details.phone,
    note: details.note || null,
    expires_at: new Date(Date.now() + REVIEW_TTL_MS).toISOString(),
  };
  await db("claims", { method: "POST", body: record, prefer: "return=minimal" });

  const summary =
    `${details.name} (${details.role}) is asking to claim ${business.name}.\n\n` +
    `Account email: ${record.email}\nCallback phone: ${details.phone}\n` +
    `Phone on the listing: ${business.phone || "none"}\n` +
    (details.note ? `Note: ${details.note}\n` : "") +
    (reason ? `Why manual: ${reason}\n` : "") +
    `\nApprove or reject it under Claims in the admin: https://socaltrades.net/admin`;
  await Promise.all([
    notifyAdmin(`Claim to review: ${business.name}`, summary),
    notifyZapier({
      event: "claim_request",
      business: business.name,
      slug: business.slug,
      name: details.name,
      role: details.role,
      phone: details.phone,
      email: record.email,
      submitted_at: new Date().toISOString(),
    }),
  ]);
  return { status: "pending_review", reason: reason || null };
}

async function start(req, user, data) {
  const ip =
    req.headers.get("x-nf-client-connection-ip") ||
    (req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  if (!(await verifyTurnstile(data["cf-turnstile-response"], ip))) {
    return json(400, { error: "Bot check failed. Please try again." });
  }

  const businessId = clean(data.business_id, 64);
  const method = data.method === "manual" ? "manual" : "email";
  const details = {
    name: clean(data.name, 120),
    role: ROLES.has(data.role) ? data.role : "owner",
    phone: clean(data.phone, 40),
    note: clean(data.note, 1000),
  };
  if (!businessId) return json(400, { error: "Missing business" });
  if (!details.name || !details.phone) {
    return json(400, { error: "Please enter your name and a phone number we can reach you at." });
  }

  const business = await loadBusiness(businessId);
  if (!business) return json(404, { error: "We could not find that business." });
  if (business.claimable === false) {
    return json(403, { error: "Claiming is turned off for this profile. Please contact us." });
  }
  if (business.claimed_by === user.id) {
    return json(200, { status: "approved", slug: business.slug, already: true });
  }

  // One open review per person per business: don't queue duplicates.
  const open = await db(
    `claims?business_id=eq.${business.id}&user_id=eq.${user.id}&status=eq.pending_review&select=id`,
  );
  if (open?.length) return json(200, { status: "pending_review", duplicate: true });

  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const recent = await db(
    `claims?user_id=eq.${user.id}&created_at=gte.${encodeURIComponent(since)}&select=id`,
  );
  if ((recent?.length || 0) >= MAX_CLAIMS_PER_HOUR) {
    return json(429, { error: "Too many attempts. Please wait an hour and try again." });
  }

  // Someone else already owns this profile: a person needs to look at it.
  if (business.claimed_by) {
    return json(200, await startManual(user, business, details,
      "This profile is already claimed by another account."));
  }
  if (method === "manual") return json(200, await startManual(user, business, details));

  const email = clean(data.email, 160).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json(400, { error: "Please enter a valid email address." });
  }
  const match = emailMatchesBusiness(email, business);
  if (!match) {
    return json(400, {
      error:
        "That email does not match this business's website or the email on its listing. Use one that does, or choose \"Verify by phone instead\" below.",
      code: "no_match",
    });
  }
  if (!emailConfigured()) {
    return json(200, await startManual(user, business, details,
      "Verification emails are not switched on yet."));
  }

  const claimId = crypto.randomUUID();
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await db("claims", {
    method: "POST",
    prefer: "return=minimal",
    body: {
      id: claimId,
      business_id: business.id,
      user_id: user.id,
      email,
      token: crypto.randomUUID(),
      method: "email",
      status: "pending_code",
      domain_matched: match === "domain",
      code_hash: hashCode(claimId, code),
      claimant_name: details.name,
      claimant_role: details.role,
      claimant_phone: details.phone,
      expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
    },
  });

  const sent = await sendEmail(
    email,
    `Your SoCal Trades code: ${code}`,
    `Your code to claim ${business.name} on SoCal Trades is:\n\n${code}\n\n` +
      `It expires in 15 minutes. If you did not ask for this, you can ignore this email.`,
  );
  if (!sent) {
    await db(`claims?id=eq.${claimId}`, { method: "DELETE" });
    return json(502, {
      error: "We could not send the email. Try again, or choose \"Verify by phone instead\".",
    });
  }
  return json(200, { status: "pending_code", claim_id: claimId, sent_to: email });
}

async function verify(user, data) {
  const claimId = clean(data.claim_id, 64);
  const code = clean(String(data.code ?? ""), 12).replace(/\D/g, "");
  if (!claimId || code.length !== 6) {
    return json(400, { error: "Enter the 6-digit code from the email." });
  }
  const rows = await db(
    `claims?id=eq.${encodeURIComponent(claimId)}&user_id=eq.${user.id}&select=*`,
  );
  const claim = rows?.[0];
  if (!claim || claim.method !== "email") return json(404, { error: "Claim not found." });
  if (claim.status === "approved") return json(200, { status: "approved" });
  if (claim.status !== "pending_code") return json(400, { error: "This code is no longer valid." });
  if (new Date(claim.expires_at).getTime() < Date.now()) {
    return json(400, { error: "This code has expired. Send a new one.", code: "expired" });
  }
  if (claim.attempts >= MAX_ATTEMPTS) {
    return json(400, { error: "Too many wrong codes. Send a new one.", code: "expired" });
  }

  const expected = Buffer.from(claim.code_hash || "", "hex");
  const actual = Buffer.from(hashCode(claim.id, code), "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    await db(`claims?id=eq.${claim.id}`, {
      method: "PATCH",
      body: { attempts: claim.attempts + 1 },
    });
    const left = MAX_ATTEMPTS - claim.attempts - 1;
    return json(400, {
      error: left > 0
        ? `That code is not right. ${left} ${left === 1 ? "try" : "tries"} left.`
        : "Too many wrong codes. Send a new one.",
    });
  }

  // Link the profile, but only if nobody claimed it in the meantime.
  const now = new Date().toISOString();
  const linked = await db(
    `businesses?id=eq.${claim.business_id}&claimed_by=is.null&select=id,name,slug`,
    { method: "PATCH", body: { claimed_by: user.id, claimed_at: now }, prefer: "return=representation" },
  );
  if (!linked?.length) {
    await db(`claims?id=eq.${claim.id}`, {
      method: "PATCH",
      body: { status: "pending_review", verified: true, code_hash: null },
    });
    return json(200, { status: "pending_review", reason: "This profile was claimed by another account." });
  }
  await db(`claims?id=eq.${claim.id}`, {
    method: "PATCH",
    body: { status: "approved", verified: true, code_hash: null, reviewed_at: now },
  });
  await notifyAdmin(
    `Profile claimed: ${linked[0].name}`,
    `${claim.claimant_name || user.email} verified ${claim.email} and now manages ${linked[0].name}.`,
  );
  return json(200, { status: "approved", slug: linked[0].slug });
}

async function mine(user) {
  const rows = await db(
    `claims?user_id=eq.${user.id}&status=neq.pending_code&select=id,method,status,created_at,business:businesses(name,slug)&order=created_at.desc`,
  );
  return json(200, { claims: rows || [] });
}

export default async (req) => {
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });
  if (!SUPABASE_URL() || !SERVICE_ROLE()) {
    return json(503, { error: "Claiming is not switched on yet. Please contact us." });
  }

  let data;
  try {
    data = await req.json();
  } catch {
    return json(400, { error: "Invalid JSON" });
  }

  try {
    const user = await currentUser(req);
    if (!user) return json(401, { error: "Please log in to claim a profile." });
    if (data.action === "start") return await start(req, user, data);
    if (data.action === "verify") return await verify(user, data);
    if (data.action === "mine") return await mine(user);
    return json(400, { error: "Unknown action" });
  } catch (err) {
    console.error("claim failed:", err);
    return json(502, { error: "Something went wrong. Please try again." });
  }
};
