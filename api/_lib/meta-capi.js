// Meta Conversions API: reports a started checkout and a paid order to Meta from the server.
// The browser Pixel (track.js) sends the same events with the same event IDs, so Meta counts each once.
// Never send or log the buyer's plain email, phone or name, and never log the token.
import crypto from "node:crypto";
import { chooseFbc } from "./fbc.js";
import { modeMatches } from "./mode.js";

const PIXEL_ID = "1486554342897347";
const GRAPH_API_VERSION = "v27.0";
const EVENTS_URL = `https://graph.facebook.com/${GRAPH_API_VERSION}/${PIXEL_ID}/events`;
const EVENT_SOURCE_URL = "https://build.zyvextech.co/checkout";
const TIMEOUT_MS = 3000;

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

// Meta's rules: email trimmed and lowercase; phone as digits only, with country code and no leading zeros.
function hashedEmail(email) {
  const value = String(email ?? "").trim().toLowerCase();
  return value ? sha256(value) : null;
}

function hashedPhone(phone) {
  const value = String(phone ?? "").replace(/\D/g, "").replace(/^0+/, "");
  return value ? sha256(value) : null;
}

// Names: lowercase, no punctuation. Words without any letter, such as an emoji, are skipped.
function nameWords(name) {
  const cleaned = String(name ?? "").toLowerCase().replace(/[\p{P}\p{S}]/gu, "");
  return cleaned.split(/\s+/).filter((word) => /\p{L}/u.test(word));
}

function withoutEmpty(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value));
}

function buildEvent({ name, id, time }, order) {
  const words = nameWords(order.name);
  return {
    event_name: name,
    event_id: id,
    event_time: time, // Unix seconds
    action_source: "website",
    event_source_url: EVENT_SOURCE_URL,
    user_data: withoutEmpty({
      em: hashedEmail(order.email),
      ph: hashedPhone(order.phone),
      fn: words.length ? sha256(words[0]) : null,
      ln: words.length > 1 ? sha256(words.at(-1)) : null,
      country: sha256("in"), // checkout only accepts Indian mobile numbers
      fbp: order.fbp,
      // Orders saved before fbc was built at checkout can have only fbclid.
      fbc: order.fbc || chooseFbc({ fbclid: order.fbclid, seenAt: Date.parse(order.created_at) }),
      client_ip_address: order.ip,
      client_user_agent: order.user_agent,
    }),
    custom_data: {
      currency: "INR",
      value: order.amount_paise / 100,
      content_name: "AI Video Editing With Claude",
      content_ids: ["ai-video-editing-claude"],
      content_type: "product",
      // Only for a sale, and undefined is left out of the JSON.
      order_id: name === "Purchase" ? order.razorpay_order_id || undefined : undefined,
    },
  };
}

// Meta can repeat a malformed token in its error message, so it is removed before logging.
function safeMessage(message, token) {
  return String(message ?? "unknown error").replaceAll(token, "[token]").replace(/\s+/g, " ").trim().slice(0, 200);
}

// The event IDs must match track.js.
// order: the orders row. payment: the Razorpay payment entity from the webhook.
// Never throws. Returns { sent: true } only when Meta accepted the event.
export function sendPurchase(order, payment) {
  return sendEvent({ name: "Purchase", id: `purchase_${order.razorpay_order_id}`, time: payment.created_at }, order);
}

// The buyer tapped Pay and the Razorpay order exists. Never throws, and is not tried again: the browser sends it too.
export function sendInitiateCheckout(order) {
  const time = Math.floor(Date.now() / 1000);
  return sendEvent({ name: "InitiateCheckout", id: `ic_${order.razorpay_order_id}`, time }, order);
}

async function sendEvent(event, order) {
  const log = { rowId: order.id, orderId: order.razorpay_order_id };

  if (!modeMatches(order)) {
    console.error(`Meta ${event.name} skipped: the order's mode does not match the Razorpay key`, log);
    return { sent: false };
  }

  // Razorpay test payments are not real sales: they only go to Meta's Test Events tab.
  const testPayment = (process.env.RAZORPAY_KEY_ID ?? "").startsWith("rzp_test_");
  const testEventCode = testPayment ? process.env.META_TEST_EVENT_CODE : undefined;
  if (testPayment && !testEventCode) {
    console.log(`Meta ${event.name} skipped: Razorpay test mode`, log);
    return { sent: false };
  }

  const token = process.env.META_CAPI_ACCESS_TOKEN;
  if (!token) {
    console.error(`Meta ${event.name} skipped: META_CAPI_ACCESS_TOKEN is not set`, log);
    return { sent: false };
  }

  try {
    // Form fields, as in Meta's own example. The token goes in the body, never in the URL.
    const form = new URLSearchParams({
      data: JSON.stringify([buildEvent(event, order)]),
      access_token: token,
    });
    if (testEventCode) form.set("test_event_code", testEventCode);

    const response = await fetch(EVENTS_URL, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS), // also covers reading the response
    });
    const result = await response.json().catch((err) => {
      if (err?.name === "TimeoutError") throw err;
      return null; // not JSON
    });
    if (!response.ok || !(result?.events_received > 0)) {
      console.error(`meta-capi: ${event.name} not accepted`, {
        ...log,
        status: response.status,
        error: safeMessage(result?.error?.message, token),
      });
      return { sent: false };
    }
    console.log(`meta-capi: ${event.name} sent`, log);
    return { sent: true };
  } catch (err) {
    console.error(`meta-capi: ${event.name} request failed`, { ...log, error: safeMessage(err?.message, token) });
    return { sent: false };
  }
}
