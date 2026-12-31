// One payment reminder email for people who tapped Pay but did not finish, when the WhatsApp reminder did not arrive.
// Who gets it is decided by payment_email_queue in migration 014.
// This email is extra: nothing here throws, and it runs last in the cron, so nothing waits for it.
// Never log an email address, a name or a phone number.
import { getSupabase } from "./supabase.js";
import { sendEmail } from "./mail.js";
import { paymentReminderEmail } from "./email-templates.js";
import { requireEnv } from "./env.js";
import { googleError } from "./google.js";
import { DbError, findOrder } from "./orders.js";
import { getPrice } from "./price.js";
import { askRazorpay } from "./whatsapp-orders.js";
import { safeText } from "./log.js";

export const MAX_PER_RUN = 10;
const EMAIL_TIMEOUT_MS = 10000;

// PAYMENT_EMAIL_ENABLED: "true" sends to everyone who qualifies, "test" only to PAYMENT_EMAIL_TEST_TO, anything else to nobody.
// Returns null when nobody may get it, { email } when only that address may, or {} for everyone.
function whoGetsIt() {
  const enabled = process.env.PAYMENT_EMAIL_ENABLED?.trim();
  if (enabled === "true") return {};
  const email = process.env.PAYMENT_EMAIL_TEST_TO?.trim().toLowerCase();
  return enabled === "test" && email ? { email } : null;
}

// The first two codes come from Postgres, the others from the Supabase API.
function check(error, step) {
  if (!error) return;
  if (["42P01", "42883", "PGRST202", "PGRST205"].includes(error.code)) {
    throw new Error("the table or function does not exist. Run migration 014.");
  }
  throw new DbError(step, error);
}

export async function readPaymentEmailQueue(mode, email) {
  const { data, error } = await getSupabase().rpc("payment_email_queue", {
    p_mode: mode,
    p_now: new Date().toISOString(),
    p_email: email ?? null,
  });
  check(error, "read the payment email queue");
  return data;
}

// supportWhatsapp and from are read here, so a missing setting is found before any email is claimed.
export function buildPaymentEmail(name) {
  return {
    from: requireEnv("MAIL_FROM"),
    ...paymentReminderEmail({ name, pricePaise: getPrice(), supportWhatsapp: requireEnv("SUPPORT_WHATSAPP") }),
    timeoutMs: EMAIL_TIMEOUT_MS,
  };
}

async function reserve(orderId, mode) {
  const { data, error } = await getSupabase().rpc("payment_email_reserve", {
    p_order_id: orderId,
    p_mode: mode,
    p_now: new Date().toISOString(),
  });
  check(error, "claim the payment email");
  return data === true;
}

// False when it could not be saved. The claim then stays, so the email is never sent a second time.
async function saveResult(orderId, fields) {
  try {
    const { error } = await getSupabase().from("payment_emails").update(fields).eq("order_id", orderId);
    check(error, "save the payment email");
    return true;
  } catch (err) {
    console.error("payment-email: could not save the result", { rowId: orderId, error: safeText(err?.message) });
    return false;
  }
}

// Returns "sent", "skipped" (not claimed), "failed" (Gmail refused it) or "unclear" (no answer: it may have arrived).
async function sendOne(item, mode) {
  const answer = await askRazorpay(item.razorpay_order_id);
  if (answer !== "unpaid") {
    console.log("payment-email: nothing sent", { rowId: item.order_id, razorpay: answer });
    return "skipped";
  }
  const order = await findOrder(item.order_id, "id");
  if (!order) return "skipped";
  const email = buildPaymentEmail(order.name);
  // Last: the database checks every rule once more, also that the order is still unpaid.
  if (!(await reserve(order.id, mode))) return "skipped";

  try {
    await sendEmail({ ...email, to: order.email });
  } catch (err) {
    const { status, message } = googleError(err);
    console.error("payment-email: not sent", { rowId: order.id, status: status ?? "no answer", error: safeText(message) });
    if (status === undefined) return "unclear";
    await saveResult(order.id, { status: "failed" });
    return "failed";
  }
  await saveResult(order.id, { status: "sent", sent_at: new Date().toISOString() });
  return "sent";
}

// Used by the cron. Starts nothing new after stopAt. Never throws.
// mode undefined: the mode column does not exist (migration 005 not run), and then neither does the queue.
export async function sendPaymentEmails(mode, stopAt) {
  let tried = 0;
  let sent = 0;
  try {
    const only = whoGetsIt();
    if (!only || mode === undefined) return;
    for (const item of await readPaymentEmailQueue(mode, only.email)) {
      if (tried >= MAX_PER_RUN || Date.now() > stopAt) break;
      const result = await sendOne(item, mode);
      if (result === "skipped") continue;
      tried += 1;
      if (result !== "sent") break; // a problem at Gmail: do not use up everyone's tries on it
      sent += 1;
    }
  } catch (err) {
    console.error("payment-email: stopped", { tried, sent, error: safeText(err?.message) });
    return;
  }
  if (tried) console.log("payment-email: done", { tried, sent });
}
