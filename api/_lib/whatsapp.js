// Sends WhatsApp messages through Meta's official Cloud API.
// Never log a phone number, a message text, the token or a WhatsApp message ID (the phone number can be read from it).
import { getSupabase } from "./supabase.js";
import { DbError } from "./orders.js";
import { modeMatches, serverMode } from "./mode.js";
import { normalizePhone } from "./phone.js";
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

// Why nothing may be sent to this phone now, or null when it may.
function blockedReason(phone) {
  if (process.env.WHATSAPP_ENABLED !== "true") return "disabled";
  if (process.env.VERCEL_ENV !== "production") {
    const testPhone = normalizePhone(process.env.WHATSAPP_TEST_NUMBER);
    if (!testPhone || phone !== testPhone) return "not_test_number";
  }
  if (!process.env.WHATSAPP_TOKEN || !process.env.WHATSAPP_PHONE_NUMBER_ID) return "not_configured";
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

// Sends one approved template, in English, for one order. Never throws.
// order: the orders row. components: the template's values in Meta's format. offerId: the offer the message carries.
// The caller decides who may get the message, for example only orders with whatsapp_consent.
// Returns { sent: true } when WhatsApp accepted it, otherwise { sent: false, reason }.
// Each order gets a template once. A failed one is not sent again: its row stays, with the error code.
export async function sendTemplate({ order, template, components = [], offerId = null }) {
  try {
    const phone = normalizePhone(order.phone);
    if (!phone) return { sent: false, reason: "bad_phone" };
    const blocked = blockedReason(phone);
    if (blocked) return { sent: false, reason: blocked };
    const mode = serverMode();
    if (!mode || !modeMatches(order)) return { sent: false, reason: "wrong_mode" };
    if (await isOptedOut(phone)) return { sent: false, reason: "opted_out" };

    // Saved before sending: when two calls come at the same time, only one gets past this line.
    const { data: row, error } = await getSupabase()
      .from("whatsapp_messages")
      .insert({ order_id: order.id, phone, template, mode, offer_id: offerId })
      .select("id")
      .single();
    if (error?.code === "23505") return { sent: false, reason: "already_sent" };
    if (error) throw new DbError("save message", error);

    const result = await postMessage({
      to: phone,
      type: "template",
      template: { name: template, language: { code: "en" }, components },
      biz_opaque_callback_data: row.id, // comes back in every status event
    });
    const messageId = result.data?.messages?.[0]?.id;
    if (result.ok && messageId) {
      await saveResult(row.id, { wa_message_id: messageId });
      return { sent: true };
    }

    const code = result.code ?? "no_response";
    console.error("whatsapp: template not sent", { rowId: row.id, template, code });
    // Without an answer it may still arrive, so the status waits for the webhook.
    await saveResult(
      row.id,
      code === "no_response"
        ? { error_code: code }
        : { status: "failed", error_code: code, failed_at: new Date().toISOString() }
    );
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
  return { sent: false, reason: result.code };
}
