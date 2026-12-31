import { waitUntil } from "@vercel/functions";
import { getSupabase } from "./_lib/supabase.js";
import { createRazorpayOrder } from "./_lib/razorpay.js";
import { isMissingColumn, serverMode } from "./_lib/mode.js";
import { chooseFbc, fbclidFromFbc } from "./_lib/fbc.js";
import { dbCode, safeText } from "./_lib/log.js";
import { checkOffer } from "./_lib/offers.js";
import { normalizePhone } from "./_lib/phone.js";
import { getPrice } from "./_lib/price.js";
import { sendInitiateCheckout } from "./_lib/meta-capi.js";

const REQUIRED_ENV = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "RAZORPAY_KEY_ID",
  "RAZORPAY_KEY_SECRET",
];

const TRACKING_FIELDS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "fbclid",
  "fbp",
  "fbc",
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const EMAIL_BLOCKED_RE = /[,;<>"'\u2018\u2019\u201c\u201d]/;

const GENERIC_ERROR = "Something went wrong. Please try again.";
const OFFER_ENDED = "This offer has ended. The price is now ₹799."; // same wording as checkout.js
const OFFER_WRONG_PHONE = "This offer works only with the WhatsApp number that received it.";

function str(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Optional tracking text: trimmed, capped in length, null when empty.
function optional(value, max = 500) {
  const v = str(value);
  return v ? v.slice(0, max) : null;
}

function readBody(req) {
  const body = req.body;
  if (!body) return {};
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  }
  return typeof body === "object" ? body : null;
}

function getIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded || "").split(",")[0].trim();
  return first || null;
}

function validate(body) {
  const name = str(body.name);
  if (name.length < 2 || name.length > 80) {
    return { error: "Please enter your name (2 to 80 characters).", field: "name" };
  }

  const email = str(body.email).toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email) || EMAIL_BLOCKED_RE.test(email)) {
    return { error: "Please enter a valid email address.", field: "email" };
  }
  const confirmEmail = str(body.confirmEmail).toLowerCase();
  if (email !== confirmEmail) {
    return { error: "The two email addresses do not match.", field: "confirmEmail" };
  }

  const phone = normalizePhone(body.phone);
  if (!phone) {
    return { error: "Please enter a valid Indian mobile number.", field: "phone" };
  }

  return { value: { name, email, phone } };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed." });
  }

  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length) {
    console.error(`create-order: missing environment variables: ${missing.join(", ")}`);
    return res.status(503).json({ error: "Checkout is not available right now." });
  }

  const body = readBody(req);
  if (!body) {
    return res.status(400).json({ error: "Invalid request." });
  }

  // Honeypot: real visitors never fill this hidden field. Its odd name keeps browser autofill away.
  if (str(body.x7q)) {
    return res.status(200).json({ ok: true });
  }

  const checked = validate(body);
  if (checked.error) {
    return res.status(400).json({ error: checked.error, field: checked.field });
  }
  const { name, email, phone } = checked.value;
  let amount = getPrice(); // never a price from the browser
  const currency = "INR";

  try {
    const supabase = getSupabase();

    // Only with an offer link. A refused offer stops here: the page shows the normal price before anyone pays it.
    let offerId;
    if (body.offer) {
      const found = await checkOffer(body.offer, { email });
      if (!found) return res.status(409).json({ error: OFFER_ENDED, offerEnded: true });
      if (normalizePhone(found.offer.phone) !== phone) {
        return res.status(400).json({ error: OFFER_WRONG_PHONE, field: "phone" });
      }
      offerId = found.offer.id;
      amount = found.price;
    }

    const row = {
      name,
      email,
      phone,
      whatsapp_consent: body.whatsappConsent === true,
      status: "started",
      amount_paise: amount,
      currency,
      mode: serverMode(),
      user_agent: optional(req.headers["user-agent"]),
      ip: getIp(req),
    };
    if (offerId) row.offer_id = offerId;
    for (const field of TRACKING_FIELDS) row[field] = optional(body[field]);
    row.fbc = chooseFbc({ fbclid: row.fbclid, cookie: row.fbc, seenAt: body.fbclidAt });
    row.fbclid ??= fbclidFromFbc(row.fbc); // the _fbc cookie can exist when the browser has no saved fbclid

    const insert = () => supabase.from("orders").insert(row).select("id").single();
    let { data: inserted, error: insertError } = await insert();
    if (isMissingColumn(insertError)) {
      delete row.mode; // migration 005 not run yet
      ({ data: inserted, error: insertError } = await insert());
    }
    if (insertError) throw insertError;
    const rowId = inserted.id;

    let rzpOrder;
    try {
      rzpOrder = await createRazorpayOrder({
        amount,
        currency,
        receipt: rowId.slice(0, 30),
        notes: { order_row_id: rowId, email },
      });
    } catch (rzpError) {
      console.error("create-order: Razorpay order failed", {
        rowId,
        status: rzpError?.statusCode ?? "no response",
        code: rzpError?.error?.code,
      });
      const { error: failError } = await supabase
        .from("orders")
        .update({ status: "failed" })
        .eq("id", rowId);
      if (failError) console.error("create-order: could not mark row failed", { rowId, code: dbCode(failError) });
      return res.status(502).json({ error: GENERIC_ERROR });
    }

    const { error: updateError } = await supabase
      .from("orders")
      .update({ razorpay_order_id: rzpOrder.id })
      .eq("id", rowId);
    if (updateError) throw updateError;

    // Nothing waits for it: Vercel lets it finish after the response. A problem here must never stop the checkout.
    try {
      waitUntil(sendInitiateCheckout({ ...row, id: rowId, razorpay_order_id: rzpOrder.id }));
    } catch (err) {
      console.error("create-order: could not start the Meta InitiateCheckout", { rowId, error: safeText(err?.message) });
    }

    return res.status(200).json({
      orderId: rzpOrder.id,
      amount,
      currency,
      keyId: process.env.RAZORPAY_KEY_ID,
      name,
      email,
      phone,
    });
  } catch (err) {
    console.error("create-order: server error", { code: err?.code, error: err instanceof Error ? safeText(err.message) : undefined });
    return res.status(500).json({ error: GENERIC_ERROR });
  }
}
