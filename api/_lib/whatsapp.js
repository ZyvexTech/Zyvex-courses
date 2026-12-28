// Sends WhatsApp messages through Meta's official Cloud API.
// Never log a phone number, a message text, the token or a WhatsApp message ID (the phone number can be read from it).
import { getSupabase } from "./supabase.js";
import { DbError } from "./orders.js";
import { modeMatches, serverMode } from "./mode.js";
import { normalizePhone } from "./phone.js";
import { alertOnce } from "./alerts.js";
import { dbCode, safeText } from "./log.js";

const GRAPH_URL = "https://graph.facebook.com/v27.0"; // newest version in Meta's changelog, December 2026
const TIMEOUT_MS = 8000;

// One call to Meta. Never throws and never tries again. code is Meta's error code,
// or "no_response" when we cannot know whether Meta did what we asked.
export async function callGraph(path, { method = "GET", body } = {}) {
  let response;
  try {
    response = await fetch(`${GRAPH_URL}/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${process.env.WHATSAPP_TOKEN?.trim()}`,
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = await response.json();
    if (response.ok) return { ok: true, data };
    return { ok: false, code: String(data?.error?.code ?? `http_${response.status}`), message: data?.error?.message };
  } catch {
    return { ok: false, code: response && !response.ok ? `http_${response.status}` : "no_response" };
  }
}

// Meta's error codes for a problem that stops every message, not only one.
const PAYMENT_CODES = [131042];
const TOKEN_CODES = [0, 3, 10, 190, 131005]; // and 200 to 299
const ALERT_EVERY_MS = 24 * 60 * 60 * 1000;

// Tells the team about a payment or token problem, at most once in 24 hours for each. Never throws.
export async function reportMetaError(rawCode) {
  const code = /^\d+$/.test(rawCode) ? Number(rawCode) : -1;
  const payment = PAYMENT_CODES.includes(code);
  if (!payment && !TOKEN_CODES.includes(code) && !(code >= 200 && code <= 299)) return;
  await alertOnce(
    payment ? "whatsapp-payment" : "whatsapp-token",
    {
      problem: payment
        ? `WhatsApp messages are not going out: Meta reports a problem with our payment method (error ${code}).`
        : `WhatsApp messages are not going out: Meta does not accept our token or its permissions (error ${code}).`,
      subject: `Course alert: WhatsApp ${payment ? "payment" : "token"} problem`,
      steps: [
        payment
          ? "Open the billing settings of our WhatsApp account in Meta Business and fix the payment method."
          : "Create a new token in Meta Business, save it in Vercel as WHATSAPP_TOKEN and redeploy.",
        "Checkout, payments, course access and emails work as normal.",
      ],
    },
    { againAfterMs: ALERT_EVERY_MS }
  );
}

// WHATSAPP_ENABLED: "true" sends to everyone, "test" only to WHATSAPP_TEST_NUMBER, anything else to nobody.
// Outside the live site it is always only the test number.
// Returns { reason } when nobody may get a message, { phone } when only that phone may, or {} for everyone.
export function whoGetsMessages() {
  const enabled = process.env.WHATSAPP_ENABLED;
  if (enabled !== "true" && enabled !== "test") return { reason: "disabled" };
  if (!process.env.WHATSAPP_TOKEN || !process.env.WHATSAPP_PHONE_NUMBER_ID) return { reason: "not_configured" };
  if (enabled === "true" && process.env.VERCEL_ENV === "production") return {};
  const phone = normalizePhone(process.env.WHATSAPP_TEST_NUMBER);
  return phone ? { phone } : { reason: "not_test_number" };
}

// The live site handles only live orders, every other site only test orders. Null when the Razorpay key does not fit.
export function messageMode() {
  const mode = process.env.VERCEL_ENV === "production" ? "live" : "test";
  return serverMode() === mode ? mode : null;
}

// Why nothing may be sent to this phone now, or null when it may.
function blockedReason(phone) {
  const allowed = whoGetsMessages();
  if (allowed.reason) return allowed.reason;
  return allowed.phone && allowed.phone !== phone ? "not_test_number" : null;
}

// Reads an approved template from Meta, so a message always has exactly the values it needs. Null when it cannot be used.
export async function readTemplate(name) {
  const accountId = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim();
  if (!accountId) {
    console.error("whatsapp: missing environment variable: WHATSAPP_BUSINESS_ACCOUNT_ID");
    return null;
  }
  const result = await callGraph(
    `${accountId}/message_templates?name=${name}&fields=name,language,status,parameter_format,components`
  );
  if (!result.ok) {
    console.error("whatsapp: could not read the template", { template: name, code: result.code });
    await reportMetaError(result.code);
    return null;
  }
  const template = result.data?.data?.find((t) => t.name === name && t.language === "en");
  if (template?.status === "APPROVED") return template;
  console.error("whatsapp: the template is not approved", { template: name, status: template?.status ?? "not found" });
  return null;
}

const VARIABLE_RE = /\{\{\s*(\w+)\s*\}\}/g;

// The template's values in Meta's format: the name in the text, button at the end of the button's link.
// Null when the template needs something else: Meta would refuse the message.
export function fillTemplate({ name: template, parameter_format: format, components = [] }, { name, button }) {
  const named = format?.toUpperCase() === "NAMED";
  const value = (variable, text) => ({ type: "text", ...(named && { parameter_name: variable }), text });
  const out = [];
  let fits = true;
  let buttons = 0;
  for (const component of components) {
    if (component.type === "HEADER" && component.format !== "TEXT") fits = false;
    if (component.type === "HEADER" || component.type === "BODY") {
      const variables = [...new Set([...(component.text ?? "").matchAll(VARIABLE_RE)].map((match) => match[1]))];
      if (variables.length > 1) fits = false;
      // Meta refuses line breaks and long spaces in a value.
      const text = String(name).replace(/\s+/g, " ").trim();
      if (variables.length) out.push({ type: component.type.toLowerCase(), parameters: [value(variables[0], text)] });
    }
    for (const [index, item] of (component.buttons ?? []).entries()) {
      const variable = item.type === "URL" && [...item.url.matchAll(VARIABLE_RE)][0]?.[1];
      if (!variable) continue;
      buttons += 1;
      out.push({ type: "button", sub_type: "url", index: String(index), parameters: [value(variable, button)] });
    }
  }
  if (fits && buttons === (button ? 1 : 0)) return out;
  console.error("whatsapp: the template needs other values than this site has, nothing sent", { template });
  return null;
}

function postMessage(message) {
  return callGraph(`${process.env.WHATSAPP_PHONE_NUMBER_ID.trim()}/messages`, {
    method: "POST",
    body: { messaging_product: "whatsapp", recipient_type: "individual", ...message },
  });
}

// Throws DbError when the database fails: then we do not know, and must not send.
export async function isOptedOut(phone) {
  const { data, error } = await getSupabase().from("whatsapp_optouts").select("phone").eq("phone", phone).maybeSingle();
  if (error) throw new DbError("find opt out", error);
  return data !== null;
}

async function saveResult(rowId, fields) {
  // A webhook event can be faster than this: then its status stays.
  const query = getSupabase().from("whatsapp_messages").update(fields).eq("id", rowId);
  const { error } = await (fields.status ? query.eq("status", "pending") : query);
  if (error) console.error("whatsapp: could not save the result", { rowId, code: dbCode(error) });
}

// Saved before sending: when two calls come at the same time, only one gets a row.
async function reserveOnce({ order, phone, template, mode, offerId }) {
  if (await isOptedOut(phone)) return { reason: "opted_out" };
  const { data, error } = await getSupabase()
    .from("whatsapp_messages")
    .insert({ order_id: order.id, phone, template, mode, offer_id: offerId })
    .select("id")
    .single();
  if (error?.code === "23505") return { reason: "already_sent" };
  if (error) throw new DbError("save message", error);
  return { rowId: data.id };
}

// Sends one approved template, in English, for one order. Never throws.
// order: the orders row. components: the template's values in Meta's format. offerId: the offer the message carries.
// reserve: checks who may get the message and saves it. Returns { rowId }, or { reason } when it must not be sent.
// The default checks only the opt out: the caller decides about everything else.
// Returns { sent: true } when WhatsApp accepted it, otherwise { sent: false, reason }.
// Each order gets a template once. A failed one is not sent again: its row stays, with the error code.
export async function sendTemplate({ order, template, components = [], offerId = null, reserve = reserveOnce }) {
  try {
    const phone = normalizePhone(order.phone);
    if (!phone) return { sent: false, reason: "bad_phone" };
    const blocked = blockedReason(phone);
    if (blocked) return { sent: false, reason: blocked };
    const mode = messageMode();
    if (!mode || !modeMatches(order)) return { sent: false, reason: "wrong_mode" };

    const { rowId, reason } = await reserve({ order, phone, template, mode, offerId });
    if (!rowId) return { sent: false, reason };

    const result = await postMessage({
      to: phone,
      type: "template",
      template: { name: template, language: { code: "en" }, components },
      biz_opaque_callback_data: rowId, // comes back in every status event
    });
    const messageId = result.data?.messages?.[0]?.id;
    if (result.ok && messageId) {
      await saveResult(rowId, { wa_message_id: messageId });
      return { sent: true };
    }

    const code = result.code ?? "no_response";
    console.error("whatsapp: template not sent", { rowId, template, code });
    // Without an answer it may still arrive, so the status waits for the webhook.
    await saveResult(
      rowId,
      code === "no_response"
        ? { error_code: code }
        : { status: "failed", error_code: code, failed_at: new Date().toISOString() }
    );
    await reportMetaError(code);
    return { sent: false, reason: code === "no_response" ? "no_response" : "refused" };
  } catch (err) {
    console.error("whatsapp: could not send the template", { orderRowId: order?.id, template, error: safeText(err?.message) });
    return { sent: false, reason: "error" };
  }
}

// Answers someone who just wrote to us. Same switch and preview guard as templates. Never throws.
// userId: WhatsApp's own ID for the person, used only when the phone number is hidden.
export async function sendAnswer({ phone, userId, text }) {
  const blocked = blockedReason(phone);
  if (blocked) return { sent: false, reason: blocked };
  const result = await postMessage({
    ...(phone ? { to: phone } : { recipient: userId }),
    type: "text",
    text: { preview_url: false, body: text },
  });
  if (result.ok) return { sent: true };
  console.error("whatsapp: answer not sent", { code: result.code });
  await reportMetaError(result.code);
  return { sent: false, reason: result.code };
}
