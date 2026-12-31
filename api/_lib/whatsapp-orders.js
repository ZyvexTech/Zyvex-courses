// The three WhatsApp messages: course link, reminder and offer.
// The reminder also goes to leads: people who entered their name and WhatsApp number at the checkout but never tapped Pay.
// WhatsApp is extra: nothing here throws, and no payment, access or email waits for it.
// Never log a phone number, a name, an offer link or its token.
import { getSupabase } from "./supabase.js";
import { cancelOffer, createOffer } from "./offers.js";
import { DbError, findOrder } from "./orders.js";
import { fetchOrderPayments } from "./razorpay.js";
import { fillTemplate, messageMode, readTemplate, sendTemplate, whoGetsMessages } from "./whatsapp.js";
import { safeText } from "./log.js";

const COURSE_LINK = "course_access";
const REMINDER = "checkout_reminder";
const OFFER = "offer_200_off";

// Call it only after the folder is shared and the access email was tried. Safe to repeat: an order gets it once.
export async function sendCourseLink(orderId) {
  try {
    if (whoGetsMessages().reason || !messageMode()) return;
    const template = await readTemplate(COURSE_LINK);
    if (!template) return;
    const order = await findOrder(orderId, "id"); // read last: it may have been refunded a moment ago
    if (order?.status !== "paid") return;
    const components = fillTemplate(template, { name: order.name, button: process.env.COURSE_FOLDER_ID?.trim() });
    if (components) await sendTemplate({ order, template: COURSE_LINK, components });
  } catch (err) {
    console.error("whatsapp: could not send the course link", { rowId: orderId, error: safeText(err?.message) });
  }
}

// Saves the message, unless the database says that it may not go out now. All the rules are in migrations 010 and 011.
async function reserve({ order, template, mode, offerId }) {
  const { data, error } = await getSupabase().rpc("whatsapp_reserve", {
    p_order_id: order.id,
    p_template: template,
    p_mode: mode,
    p_now: new Date().toISOString(),
    p_offer_id: offerId,
  });
  if (error) throw new DbError("reserve message", error);
  return data ? { rowId: data } : { reason: "not_allowed" };
}

// The same for a lead. The phone is checked again: it may have been corrected a moment ago.
async function reserveLead({ order: lead, phone, mode }) {
  const { data, error } = await getSupabase().rpc("whatsapp_lead_reserve", {
    p_lead_id: lead.id,
    p_phone: phone,
    p_mode: mode,
    p_now: new Date().toISOString(),
  });
  if (error) throw new DbError("reserve message for a lead", error);
  return data ? { rowId: data } : { reason: "not_allowed" };
}

// "unpaid", "paid" (or about to be: the webhook takes care of it) or "unknown" when Razorpay did not answer.
export async function askRazorpay(razorpayOrderId) {
  if (!razorpayOrderId) return "unpaid"; // never reached Razorpay
  const payments = await fetchOrderPayments(razorpayOrderId);
  if (!payments) return "unknown";
  return payments.some((p) => ["authorized", "captured", "refunded"].includes(p.status)) ? "paid" : "unpaid";
}

async function sendReminder(order, template, reserveWith = reserve) {
  const components = fillTemplate(template, { name: order.name });
  if (!components) return { sent: false, reason: "bad_template" };
  return sendTemplate({ order, template: REMINDER, components, reserve: reserveWith });
}

async function sendOffer(order, template) {
  if (!fillTemplate(template, { name: order.name, button: "x" })) return { sent: false, reason: "bad_template" };
  const offer = await createOffer(order.id);
  if (!offer) return { sent: false, reason: "not_allowed" };
  const button = new URL(offer.link).searchParams.get("offer");
  const components = fillTemplate(template, { name: order.name, button });
  const result = await sendTemplate({ order, template: OFFER, components, offerId: offer.offerId, reserve });
  // Without an answer from Meta the message may still arrive, and then its link must work.
  if (!result.sent && result.reason !== "no_response") await cancelOffer(offer.offerId);
  return result;
}

// Reminders for leads. Throws when the database fails.
async function sendLeadReminders({ mode, phone, stopAt, sent }) {
  const { data: leads, error } = await getSupabase().rpc("whatsapp_lead_queue", {
    p_mode: mode,
    p_now: new Date().toISOString(),
    p_phone: phone ?? null,
  });
  if (error) throw new DbError("read the leads, is migration 011 run?", error);
  const template = leads.length ? await readTemplate(REMINDER) : null;
  if (!template) return;
  for (const lead of leads) {
    if (Date.now() > stopAt) return;
    const result = await sendReminder({ id: lead.lead_id, name: lead.name, phone: lead.phone, mode }, template, reserveLead);
    if (result.sent) sent.leads += 1;
    else if (result.reason !== "not_allowed") return;
  }
}

// Used by the cron. Deletes leads after 30 days, also while WhatsApp is switched off. Never throws.
export async function deleteOldLeads() {
  try {
    const { error } = await getSupabase().rpc("checkout_leads_cleanup", { p_now: new Date().toISOString() });
    if (error) throw new DbError("delete old leads, is migration 011 run?", error);
  } catch (err) {
    console.error("whatsapp: could not delete old leads", { error: safeText(err?.message) });
  }
}

// Used by the cron. Starts nothing new after stopAt. Never throws. Returns how many of each were sent.
export async function sendCheckoutMessages(stopAt) {
  const sent = { [REMINDER]: 0, [OFFER]: 0, leads: 0 };
  try {
    const { phone, reason } = whoGetsMessages();
    const mode = messageMode();
    if (reason || !mode) return sent;

    const { data: queue, error } = await getSupabase().rpc("whatsapp_queue", {
      p_mode: mode,
      p_now: new Date().toISOString(),
      p_phone: phone ?? null,
    });
    if (error) throw new DbError("read the WhatsApp queue, is migration 010 run?", error);

    for (const name of [REMINDER, OFFER]) {
      const due = queue.filter((item) => item.template === name);
      const template = due.length ? await readTemplate(name) : null;
      if (!template) continue;
      for (const item of due) {
        if (Date.now() > stopAt) return sent;
        const paid = await askRazorpay(item.razorpay_order_id);
        if (paid === "unknown") return sent;
        if (paid === "paid") {
          console.error("whatsapp: Razorpay has a payment for this unpaid order, nothing sent", { rowId: item.order_id });
          continue;
        }
        const order = await findOrder(item.order_id, "id");
        if (!order) continue;
        const result = await (name === REMINDER ? sendReminder : sendOffer)(order, template);
        if (result.sent) sent[name] += 1;
        // A problem at Meta or in the database: do not use up everyone's only message on it.
        else if (result.reason !== "not_allowed") return sent;
      }
    }
    // Last: orders come first when the daily limit is close.
    await sendLeadReminders({ mode, phone, stopAt, sent });
  } catch (err) {
    console.error("whatsapp: checkout messages stopped", { error: safeText(err?.message) });
  }
  return sent;
}
