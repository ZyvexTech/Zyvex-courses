// WhatsApp webhook: message statuses, replies and opt outs.
// Meta sends an event again until it gets a 200, so every step here is safe to repeat.
// Never log a phone number, a message text or a WhatsApp message ID (the phone number can be read from it).
import crypto from "node:crypto";
import { getSupabase } from "./_lib/supabase.js";
import { emailTeam } from "./_lib/alerts.js";
import { DbError } from "./_lib/orders.js";
import { cancelOffer, startOffer } from "./_lib/offers.js";
import { isOptedOut, reportMetaError, sendAnswer } from "./_lib/whatsapp.js";
import { safeText } from "./_lib/log.js";

const REQUIRED_ENV = ["WHATSAPP_APP_SECRET", "WHATSAPP_BUSINESS_ACCOUNT_ID", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"];

const STOP_ANSWER = "You won't get any more messages from us here. For help, message us on +91 73063 38097.";
const HELP_ANSWER = "This number only sends order updates. For help, message us on +91 73063 38097.";
const HELP_EVERY_MS = 24 * 60 * 60 * 1000;

// Which statuses each event may replace. A late event finds a newer status and changes nothing.
const REPLACES = new Map([
  ["sent", ["pending"]],
  ["failed", ["pending", "sent"]],
  ["delivered", ["pending", "sent", "failed"]],
  ["read", ["pending", "sent", "failed", "delivered"]],
]);
const ROW_ID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function reply(status, body) {
  return Response.json(body, { status });
}

function sameText(a, b) {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function isValidSignature(rawBody, signature, secret) {
  if (!signature) return false;
  return sameText(signature, `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`);
}

// WhatsApp sends numbers with the country code and no plus sign.
function toPhone(waId) {
  const digits = String(waId ?? "").replace(/\D/g, "");
  return digits ? `+${digits}` : null;
}

function toTime(seconds) {
  const ms = Number(seconds) * 1000;
  return new Date(ms > 0 ? ms : Date.now()).toISOString();
}

// People with a WhatsApp username can write without a phone number.
// Earlier status events told us which phone their WhatsApp ID belongs to.
async function findPhone(waId, userId) {
  if (waId || !userId) return toPhone(waId);
  const { data, error } = await getSupabase().from("whatsapp_messages").select("phone").eq("wa_user_id", userId).limit(1);
  if (error) throw new DbError("find phone", error);
  return data[0]?.phone ?? null;
}

async function saveOptOut(phone, how, time) {
  const { error } = await getSupabase().from("whatsapp_optouts").insert({ phone, how, opted_out_at: time });
  if (error && error.code !== "23505") throw new DbError("save opt out", error); // 23505: already saved
}

// Only Meta's code and title. Its longer texts can hold details about the person.
async function handleError(error, rowId) {
  const title = safeText(error?.title ?? "no title").replace(/\+?\d[\d\s-]{6,}\d/g, "[number]");
  console.error("whatsapp-webhook: Meta reported an error", { rowId, code: error?.code ?? "unknown", title });
  await reportMetaError(error?.code);
}

function handleAccountError(error) {
  return handleError(error, "none");
}

async function handleStatus(event) {
  // Our row ID comes back with the event. It works even before the WhatsApp message ID is saved.
  const rowId = event.biz_opaque_callback_data;
  // Before anything else: also for messages that are not in our database.
  if (event.status === "failed") {
    await handleError(event.errors?.[0], ROW_ID_RE.test(rowId) ? rowId : "not a message of this site");
  }

  const replaces = REPLACES.get(event.status);
  if (!replaces || !event.id) return;
  const find = getSupabase().from("whatsapp_messages").select("id, offer_id");
  const { data: row, error } = await (
    ROW_ID_RE.test(rowId) ? find.eq("id", rowId) : find.eq("wa_message_id", event.id)
  ).maybeSingle();
  if (error) throw new DbError("find message", error);
  if (!row) return; // an automatic answer, or a message this site did not send

  const fields = {
    status: event.status,
    [`${event.status}_at`]: toTime(event.timestamp),
    wa_message_id: event.id,
    error_code: event.status === "failed" ? String(event.errors?.[0]?.code ?? "unknown") : null,
  };
  if (event.recipient_user_id) fields.wa_user_id = event.recipient_user_id;
  const { error: saveError } = await getSupabase()
    .from("whatsapp_messages")
    .update(fields)
    .eq("id", row.id)
    .in("status", replaces);
  if (saveError) throw new DbError("save status", saveError);

  // Not only when the status changed: a repeated event finishes the job if this failed the first time.
  if (row.offer_id && (event.status === "delivered" || event.status === "read")) await startOffer(row.offer_id);
  if (row.offer_id && event.status === "failed" && !(await cancelOffer(row.offer_id))) throw new Error("offer not cancelled");
}

async function handlePreference(event) {
  if (event.category !== "marketing_messages" || event.value !== "stop") return;
  const phone = await findPhone(event.wa_id, event.user_id);
  if (phone) await saveOptOut(phone, "whatsapp_setting", toTime(event.timestamp));
  else console.error("whatsapp-webhook: opt out from a hidden number we do not know");
}

function messageText(message) {
  const { type } = message;
  return (
    message.text?.body ??
    message.button?.text ??
    message.interactive?.button_reply?.title ??
    message.interactive?.list_reply?.title ??
    message.reaction?.emoji ??
    [`[${type ?? "unknown"}]`, message[type]?.caption].filter(Boolean).join(" ")
  );
}

function isStop(text) {
  return /^(stop|unsubscribe)$/i.test(text.replace(/^[\s\p{P}\p{Cf}]+|[\s\p{P}\p{Cf}]+$/gu, ""));
}

// True for one caller only: never again for "stop", and once in 24 hours for "help".
async function claimAnswer(recipient, kind) {
  const replies = () => getSupabase().from("whatsapp_replies");
  if (kind === "help") {
    const { data, error } = await replies()
      .update({ sent_at: new Date().toISOString() })
      .eq("recipient", recipient)
      .eq("kind", kind)
      .lt("sent_at", new Date(Date.now() - HELP_EVERY_MS).toISOString())
      .select("recipient");
    if (error) throw new DbError("claim answer", error);
    if (data.length) return true;
  }
  const { error } = await replies().insert({ recipient, kind });
  if (error && error.code !== "23505") throw new DbError("claim answer", error);
  return !error;
}

async function answerOnce(phone, userId, kind) {
  const recipient = phone ?? userId;
  if (!(await claimAnswer(recipient, kind))) return;
  const result = await sendAnswer({ phone, userId, text: kind === "stop" ? STOP_ANSWER : HELP_ANSWER });
  // Not sent for sure: the next message may be answered. Without a response it may have arrived, so do not repeat it.
  if (!result.sent && result.reason !== "no_response") {
    await getSupabase().from("whatsapp_replies").delete().eq("recipient", recipient).eq("kind", kind);
  }
}

function tellTeam(phone, text, stopNotSaved) {
  return emailTeam(
    {
      problem: stopNotSaved
        ? "Someone asked to stop WhatsApp messages, but WhatsApp hides their number and we do not know it. The opt out is not saved."
        : "Someone replied to our WhatsApp order updates number.",
      subject: stopNotSaved ? "Course alert: WhatsApp opt out not saved" : "Course: new WhatsApp reply",
      details: [
        ["Phone", phone ?? "hidden by WhatsApp"],
        ["Message", text],
      ],
      steps: ["If the person needs help, message them from the support WhatsApp number."],
    },
    {}
  );
}

async function handleMessage(message) {
  if (!message.id || message.type === "system") return; // system: someone changed their number, not a reply
  const userId = message.from_user_id;
  const phone = await findPhone(message.from, userId);
  if (!phone && !userId) return;
  const text = String(messageText(message));
  const stop = isStop(text);

  // First of all, and safe to repeat: an opt out must never be lost.
  if (stop && phone) await saveOptOut(phone, "stop_reply", toTime(message.timestamp));

  const inbound = () => getSupabase().from("whatsapp_inbound");
  const { error } = await inbound().insert({ wa_message_id: message.id, phone, received_at: toTime(message.timestamp) });
  if (error?.code === "23505") return; // handled before
  if (error) throw new DbError("save incoming message", error);

  try {
    if (stop) await answerOnce(phone, userId, "stop");
    // After an opt out we stay silent, but the team still gets the message.
    else if (!phone || !(await isOptedOut(phone))) await answerOnce(phone, userId, "help");

    if ((!stop || !phone) && !(await tellTeam(phone, text, stop))) throw new Error("team email not sent");
  } catch (err) {
    await inbound().delete().eq("wa_message_id", message.id); // so that Meta's next try is not skipped
    throw err;
  }
}

export async function GET(request) {
  const params = new URL(request.url).searchParams;
  const token = process.env.WHATSAPP_VERIFY_TOKEN;
  if (!token || params.get("hub.mode") !== "subscribe" || !sameText(params.get("hub.verify_token") ?? "", token)) {
    return reply(403, { error: "Forbidden." });
  }
  return new Response(params.get("hub.challenge") ?? "", { headers: { "Content-Type": "text/plain" } });
}

export async function POST(request) {
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length) {
    console.error(`whatsapp-webhook: missing environment variables: ${missing.join(", ")}`);
    return reply(500, { error: "Webhook is not configured." });
  }

  // Exact raw bytes, before any parsing.
  const rawBody = Buffer.from(await request.arrayBuffer());
  if (!isValidSignature(rawBody, request.headers.get("x-hub-signature-256"), process.env.WHATSAPP_APP_SECRET)) {
    console.error("whatsapp-webhook: missing or invalid signature");
    return reply(401, { error: "Invalid signature." });
  }

  let body;
  try {
    body = JSON.parse(rawBody.toString("utf8"));
  } catch {
    console.error("whatsapp-webhook: signed body is not valid JSON");
    return reply(400, { error: "Invalid body." });
  }

  // Only our account and our number. The support number must never get automatic answers.
  const accountId = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID.trim();
  const numberId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  const values = (body?.entry ?? [])
    .filter((entry) => String(entry?.id) === accountId)
    .flatMap((entry) => entry.changes ?? [])
    .map((change) => change?.value)
    .filter((value) => value && (!numberId || value.metadata?.phone_number_id === numberId));

  // One event that fails must not stop the others.
  let failed = false;
  for (const value of values) {
    for (const [handle, events] of [
      [handleStatus, value.statuses],
      [handleAccountError, value.errors],
      [handlePreference, value.user_preferences],
      [handleMessage, value.messages],
    ]) {
      for (const event of events ?? []) {
        try {
          await handle(event);
        } catch (err) {
          failed = true;
          console.error("whatsapp-webhook: error, Meta will retry", { step: handle.name, error: safeText(err?.message) });
        }
      }
    }
  }
  return failed ? reply(500, { error: "Temporary error." }) : reply(200, { ok: true });
}
