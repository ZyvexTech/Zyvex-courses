// Saves the name and WhatsApp number of someone who entered them at the checkout, under the WhatsApp notice, but has not tapped Pay,
// so the cron can send one reminder. checkout.js calls it and never waits for the answer.
// The answer is the same for every phone, saved before or not. Never log the name, the phone, the IP address or the ID.
import crypto from "node:crypto";
import { getSupabase } from "./_lib/supabase.js";
import { serverMode } from "./_lib/mode.js";
import { normalizePhone } from "./_lib/phone.js";
import { dbCode } from "./_lib/log.js";

const REQUIRED_ENV = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "RAZORPAY_KEY_ID"];
const MAX_BODY = 2000;
const MAX_CONSENT_AGE_MS = 24 * 60 * 60 * 1000;
const ID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// The name goes into a WhatsApp message, so it must not carry someone's link or phone number.
const LINK_RE = /[/@<>]|\d{5}|www\.|\.(?:com|in|co|net|org|io|me|ly|link|xyz|shop|site|top|info)\b/i;

function reply(status, error) {
  return new Response(error ? JSON.stringify({ error }) : null, {
    status,
    headers: { "Cache-Control": "no-store", ...(error && { "Content-Type": "application/json" }) },
  });
}

function methodNotAllowed() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

// Only our own checkout page. Browsers send Origin with every POST, and a page cannot change it.
function isOwnPage(request) {
  try {
    return new URL(request.headers.get("origin")).host === request.headers.get("host");
  } catch {
    return false;
  }
}

function hashKey(kind, value) {
  const hash = crypto.createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY).update(`${kind}:${value}`).digest("hex");
  return `${kind}:${hash}`;
}

export async function POST(request) {
  if (!isOwnPage(request)) return reply(403, "Forbidden.");

  const mode = serverMode();
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length || !mode) {
    console.error(`checkout-lead: missing or wrong environment variables: ${missing.join(", ") || "RAZORPAY_KEY_ID"}`);
    return reply(503, "Not available.");
  }

  let body;
  try {
    const text = await request.text();
    body = text.length <= MAX_BODY ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!ID_RE.test(body?.id)) return reply(400, "Invalid request.");

  const now = Date.now();
  // Vercel sets this header itself, so a visitor cannot choose it.
  const ip = (request.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
  const shared = { p_id: body.id, p_ip_key: hashKey("ip", ip), p_now: new Date(now).toISOString() };

  let call;
  const name = typeof body.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
  if (body.remove === true || LINK_RE.test(name)) {
    call = ["checkout_lead_delete", shared];
  } else {
    const phone = normalizePhone(body.phone);
    const change = body.change;
    if (body.consent !== true || !phone || name.length < 2 || name.length > 80) return reply(400, "Invalid request.");
    if (!Number.isInteger(change) || change < 1 || change > 1e6) return reply(400, "Invalid request.");
    // How long ago the valid number was entered, not a time: the visitor's clock can be wrong.
    const age = Math.min(Math.max(Number(body.consentAge) || 0, 0), MAX_CONSENT_AGE_MS);
    call = [
      "checkout_lead_save",
      {
        ...shared,
        p_change: change,
        p_name: name,
        p_phone: phone,
        p_consent_at: new Date(now - age).toISOString(),
        p_mode: mode,
        p_phone_key: hashKey("phone", phone),
      },
    ];
  }

  let error;
  try {
    ({ error } = await getSupabase().rpc(...call));
  } catch (err) {
    error = err;
  }
  if (!error) return reply(204);
  console.error("checkout-lead: could not save, is migration 011 run?", { step: call[0], code: dbCode(error) });
  return reply(500, "Temporary error.");
}

export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
