// Tells the checkout page whether a private offer link can still be used.
// Answers only { valid, price (paise), expiresAt }. Never a name, phone, email or reason, and never log the token.
import { checkOffer } from "./_lib/offers.js";
import { getPrice } from "./_lib/price.js";
import { safeText } from "./_lib/log.js";

const REQUIRED_ENV = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "RAZORPAY_KEY_ID"];

function reply(status, body, headers) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

function methodNotAllowed() {
  return reply(405, { error: "Method not allowed." }, { Allow: "POST" });
}

export async function POST(request) {
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length) {
    console.error(`check-offer: missing environment variables: ${missing.join(", ")}`);
    return reply(503, { error: "Checkout is not available right now." });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return reply(400, { error: "Invalid request." });
  }

  try {
    const found = await checkOffer(body?.token);
    if (!found) return reply(200, { valid: false, price: getPrice(), expiresAt: null });
    return reply(200, { valid: true, price: found.price, expiresAt: new Date(found.offer.expires_at).toISOString() });
  } catch (err) {
    console.error("check-offer: server error", { error: safeText(err?.message) });
    return reply(500, { error: "Something went wrong. Please try again." });
  }
}

export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
