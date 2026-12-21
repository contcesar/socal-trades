// Admin-only endpoint to approve or reject a profile claim waiting for review.
// The caller sends their Supabase access token; we confirm they are in the
// `admins` table, update the claim (and on approval, link the business to the
// claimant's account), then email the claimant the outcome when Resend is set.
//
// POST JSON { claim_id, decision: "approve" | "reject" }
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY, EMAIL_FROM

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export default async (req) => {
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_URL || !SERVICE_ROLE) return json(503, { error: "Not configured" });

  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) return json(401, { error: "Not authenticated" });

  let data;
  try {
    data = await req.json();
  } catch {
    return json(400, { error: "Invalid JSON" });
  }
  const claimId = typeof data.claim_id === "string" ? data.claim_id.trim() : "";
  const decision = data.decision;
  if (!claimId || (decision !== "approve" && decision !== "reject")) {
    return json(400, { error: "Missing claim or decision" });
  }

  const db = async (path, { method = "GET", body, prefer } = {}) => {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      method,
      headers: {
        apikey: SERVICE_ROLE,
        Authorization: `Bearer ${SERVICE_ROLE}`,
        "Content-Type": "application/json",
        ...(prefer ? { Prefer: prefer } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Supabase ${method} ${path} -> ${res.status}: ${text}`);
    return text ? JSON.parse(text) : null;
  };

  try {
    // Who is this token, and are they an admin?
    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SERVICE_ROLE, Authorization: `Bearer ${token}` },
    });
    if (!userRes.ok) return json(401, { error: "Invalid session" });
    const admin = await userRes.json();
    if (!admin?.id) return json(401, { error: "Invalid session" });
    const adminRows = await db(`admins?user_id=eq.${admin.id}&select=user_id`);
    if (!adminRows?.length) return json(403, { error: "Admins only" });

    const claims = await db(
      `claims?id=eq.${encodeURIComponent(claimId)}&select=*,business:businesses(id,name,slug)`,
    );
    const claim = claims?.[0];
    if (!claim) return json(404, { error: "Claim not found" });
    if (claim.status !== "pending_review") {
      return json(400, { error: `This claim is already ${claim.status.replace("_", " ")}.` });
    }

    const now = new Date().toISOString();
    if (decision === "approve") {
      if (!claim.user_id) return json(400, { error: "This claim has no account to link." });
      // Admin decision wins: this also transfers a profile claimed by someone else.
      await db(`businesses?id=eq.${claim.business_id}`, {
        method: "PATCH",
        body: { claimed_by: claim.user_id, claimed_at: now },
      });
    }
    await db(`claims?id=eq.${claim.id}`, {
      method: "PATCH",
      body: {
        status: decision === "approve" ? "approved" : "rejected",
        verified: decision === "approve",
        reviewed_at: now,
        reviewed_by: admin.id,
      },
    });

    const name = claim.business?.name || "your business";
    const key = process.env.RESEND_API_KEY;
    const from = process.env.EMAIL_FROM;
    if (key && from && claim.email) {
      const text =
        decision === "approve"
          ? `Good news: your claim for ${name} on SoCal Trades was approved. Log in to see it on your account: https://socaltrades.net/account`
          : `We could not confirm your claim for ${name} on SoCal Trades. If you think this is a mistake, reply to this email or contact us at https://socaltrades.net/contact`;
      try {
        await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from,
            to: claim.email,
            subject: decision === "approve" ? `Claim approved: ${name}` : `About your claim for ${name}`,
            text,
          }),
        });
      } catch (err) {
        console.error("Claimant notify failed (non-fatal):", err);
      }
    }
    return json(200, { status: decision === "approve" ? "approved" : "rejected" });
  } catch (err) {
    console.error("claim-review failed:", err);
    return json(502, { error: "Request failed" });
  }
};
