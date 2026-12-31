// What happens when Razorpay reports a payment or a refund.
// Used by the webhook, and by the cron for payments the webhook missed.
import { waitUntil } from "@vercel/functions";
import { getSupabase } from "./supabase.js";
import { grantAccess, removeFolderAccess, sendAccessAlert } from "./access.js";
import { alertOnce } from "./alerts.js";
import { sendInvoiceLater } from "./invoices.js";
import { sendPurchase } from "./meta-capi.js";
import { useOffer } from "./offers.js";
import { modeMatches, orderMode, serverMode } from "./mode.js";
import { DbError, findOrder, otherPaidOrder, updateRow } from "./orders.js";
import { sendCourseLink } from "./whatsapp-orders.js";
import { safeText } from "./log.js";

function rupees(paise) {
  return typeof paise === "number" ? `\u20b9${paise / 100}` : "unknown";
}

// Sent once per order and kind of event. The row is marked too, so the cron does not report it again.
export async function sendModeAlert(order, paymentId = order.razorpay_payment_id, what = "payment") {
  const mode = orderMode(order);
  const orderId = order.razorpay_order_id;
  const sent = await alertOnce(`mode:${what}:${orderId ?? order.id}`, {
    problem: `A ${what} for a ${mode} order reached the site while it uses ${serverMode()} Razorpay keys. Nothing was changed and no access was given.`,
    subject: `Course alert: ${what} for a ${mode} order on the ${serverMode()} site`,
    order,
    orderId,
    paymentId,
    steps: [
      "If this was your own test, no action is needed. Turn off the test webhook in Razorpay.",
      "If a real buyer paid, check the payment in Razorpay and the RAZORPAY_KEY_ID in Vercel.",
    ],
  });
  if (sent) await updateRow(order.id, { access_alert_sent_at: new Date().toISOString() }, "access_alert_sent_at");
}

// Longer than a function can run, so a claim this old means that the server stopped before it finished.
const META_CLAIM_MS = 10 * 60 * 1000;

// Only one caller gets the order back, even when webhooks and the cron run at the same moment. The others get null.
// Throws DbError when the database fails: then nothing is sent, and the cron tries again.
async function claimPurchase(row) {
  const now = Date.now();
  const { data, error } = await getSupabase()
    .from("orders")
    .update({ meta_purchase_claimed_at: new Date(now).toISOString() })
    .eq("id", row.id)
    .eq("status", "paid")
    .is("meta_purchase_sent_at", null)
    .or(`meta_purchase_claimed_at.is.null,meta_purchase_claimed_at.lt."${new Date(now - META_CLAIM_MS).toISOString()}"`)
    .select("*")
    .maybeSingle();
  if (error) throw new DbError("claim the Meta Purchase", error);
  return data;
}

// Reports the sale to Meta once per order. Never throws: a Meta or database problem here
// must not affect the payment, course access or the webhook's response. Returns true when it was sent now.
// Also used by the cron, for orders whose first try failed.
export async function reportPurchase(payment, log, justPaid) {
  try {
    // Read the row again: the other paid event may have sent the Purchase in the meantime.
    let row = await findOrder(payment.order_id);
    if (!row || row.status === "refunded" || row.meta_purchase_sent_at) return false;
    // Column missing (migration 003 not run yet): only the event that marked the order paid sends.
    if (row.meta_purchase_sent_at === undefined && !justPaid) return false;

    // Column missing (migration 012 not run yet): sent without a claim, as before.
    const claims = row.meta_purchase_claimed_at !== undefined;
    if (claims) row = await claimPurchase(row);
    if (!row) return false; // another caller is sending it, or has sent it

    const result = await sendPurchase(row, payment);
    if (!result.sent) {
      // If this fails too, the claim runs out by itself.
      if (claims) await updateRow(row.id, { meta_purchase_claimed_at: null }, "meta_purchase_claimed_at");
      return false;
    }
    const sent = { meta_purchase_sent_at: new Date().toISOString() };
    // Tried twice: without this record the cron would send it again, and Meta could count it twice.
    if (!(await updateRow(row.id, sent, "meta_purchase_sent_at"))) await updateRow(row.id, sent, "meta_purchase_sent_at");
    return true;
  } catch (err) {
    console.error("payments: could not finish the Meta Purchase", { ...log, error: safeText(err?.message) });
    return false;
  }
}

// The WhatsApp course link, once the folder is shared and the access email was tried. Nothing waits for it:
// Vercel lets it finish after the response. emailed undefined: another run is sending the email, and does this too.
export function sendCourseLinkLater(row, { granted, emailed }) {
  if (granted && emailed !== undefined) waitUntil(sendCourseLink(row.id));
}

// Gives access and records it. Returns grantAccess's result, or null when it broke unexpectedly.
async function giveAccess(row, log) {
  let result;
  try {
    result = await grantAccess(row);
  } catch (err) {
    console.error("payments: grantAccess failed", { ...log, rowId: row.id, error: safeText(err?.message) });
    return null;
  }
  sendCourseLinkLater(row, result);
  if (result.granted) {
    const { error } = await getSupabase()
      .from("orders")
      .update({ access_granted_at: new Date().toISOString() })
      .eq("id", row.id);
    if (error) throw new DbError("set access_granted_at", error);
  }
  return result;
}

async function alertSecondPayment(row, payment) {
  if (!row.razorpay_payment_id || !payment.id || row.razorpay_payment_id === payment.id) return;
  const refunded = row.status === "refunded";
  await alertOnce(`second:${payment.id}`, {
    problem: refunded
      ? "A new payment arrived for an order that was already refunded. No access was given."
      : "A second payment arrived for an order that is already paid.",
    subject: `Course alert: second payment for one order: ${row.name}`,
    order: row,
    orderId: row.razorpay_order_id,
    paymentId: payment.id,
    details: [["First payment ID", row.razorpay_payment_id]],
    steps: refunded
      ? ["Check the order in Razorpay.", "Refund this payment, or ask the buyer to place a new order."]
      : [
          "Check both payments in Razorpay.",
          "If the buyer paid twice, refund the payment ID shown above, not the first one. Refunding the first one removes the buyer's access.",
        ],
  });
}

async function alertDoubleOrder(row) {
  try {
    const other = await otherPaidOrder(row);
    if (!other) return;
    await alertOnce(`double:${row.razorpay_order_id}`, {
      problem: "The same email already has another paid order. The buyer may have paid twice.",
      subject: `Course alert: possible double payment: ${row.name}`,
      order: row,
      orderId: row.razorpay_order_id,
      paymentId: row.razorpay_payment_id,
      details: [
        ["Other paid order ID", other.razorpay_order_id],
        ["Other payment ID", other.razorpay_payment_id],
      ],
      steps: [
        "Course access works as normal. Nothing was refunded.",
        "Check both orders in Razorpay. If the buyer paid twice by mistake, refund one of them. Access stays because of the other order.",
      ],
    });
  } catch (err) {
    console.error("payments: could not check for a double payment", { rowId: row.id, error: safeText(err?.message) });
  }
}

// Handles one captured payment. Safe to call more than once for the same payment.
// Throws DbError when the database fails, so the caller can try again later.
// Returns "paid", "wrong_amount", "offer_ended", "wrong_mode", "refunded" or "unknown_order".
export async function processPaid(payment, event) {
  const orderId = payment?.order_id;
  const paymentId = payment?.id;
  const log = { event, orderId, paymentId };

  const row = orderId ? await findOrder(orderId) : null;
  if (!row) {
    console.error("payments: no orders row for this payment", log);
    if (paymentId) {
      await alertOnce(`unknown:${paymentId}`, {
        problem: "A payment arrived for an order that is not in our database. No access was given.",
        subject: "Course alert: payment for an unknown order",
        orderId,
        paymentId,
        details: [["Amount paid", rupees(payment.amount)]],
        steps: [
          "Open the payment in Razorpay to see who paid and for what.",
          "If it was for the course, give access by hand or refund it.",
        ],
      });
    }
    return "unknown_order";
  }

  if (!modeMatches(row)) {
    console.error("payments: the order's mode does not match the Razorpay key", { ...log, rowId: row.id });
    await sendModeAlert(row, paymentId);
    return "wrong_mode";
  }

  if (row.status === "refunded") {
    await alertSecondPayment(row, payment);
    return "refunded";
  }

  if (row.status === "paid") {
    try {
      // Already paid but access never recorded: try granting access again.
      if (!row.access_granted_at) {
        console.log("payments: paid without access, retrying grantAccess", { ...log, rowId: row.id });
        await giveAccess(row, log);
      }
    } finally {
      await reportPurchase(payment, log, false);
      await alertSecondPayment(row, payment);
      if (!row.access_granted_at) sendInvoiceLater(row, payment);
    }
    return "paid";
  }

  if (payment.amount !== row.amount_paise || payment.currency !== "INR") {
    const wrongCurrency = payment.currency !== "INR";
    console.error("payments: amount or currency mismatch, not marking paid", {
      ...log,
      rowId: row.id,
      paidAmount: payment.amount,
      expectedAmount: row.amount_paise,
      paidCurrency: payment.currency,
      expectedCurrency: "INR",
    });
    await alertOnce(`amount:${paymentId}`, {
      problem: wrongCurrency
        ? "A payment has the wrong currency. The order is not marked paid and no access was given."
        : "A payment has the wrong amount. The order is not marked paid and no access was given.",
      subject: `Course alert: wrong payment ${wrongCurrency ? "currency" : "amount"}: ${row.name}`,
      order: row,
      orderId,
      paymentId,
      details: [
        ["Expected", `${row.amount_paise / 100} INR`],
        ["Paid", `${payment.amount / 100} ${payment.currency}`],
      ],
      steps: [
        "Open the payment in Razorpay and check why it is different.",
        "Refund it, or give the buyer access by hand.",
      ],
    });
    return "wrong_amount";
  }

  // Only orders priced with a private offer. Marks the offer used, before the order is marked paid:
  // if the next step fails, Razorpay sends the event again and the same order gets through.
  if (row.offer_id) {
    const problem = await useOffer(row, payment);
    if (problem) {
      console.error("payments: the offer cannot be used, not marking paid", { ...log, rowId: row.id, problem });
      await alertOnce(`offer:${paymentId}`, {
        problem:
          problem === "used"
            ? "A payment used a discount offer that was already used for another order. The order is not marked paid and no access was given."
            : "A payment at the discount price was made after the offer had ended. The order is not marked paid and no access was given.",
        subject: `Course alert: payment with an ended offer: ${row.name}`,
        order: row,
        orderId,
        paymentId,
        details: [["Paid", `${payment.amount / 100} ${payment.currency}`]],
        steps: ["Open the payment in Razorpay.", "Refund it, or give the buyer access by hand."],
      });
      return "offer_ended";
    }
  }

  // The status filters make this safe when payment.captured, order.paid and a refund arrive
  // at the same time: only one paid event gets the row back, and a refunded order never does.
  const { data: paidRow, error: paidError } = await getSupabase()
    .from("orders")
    .update({ status: "paid", razorpay_payment_id: paymentId })
    .eq("id", row.id)
    .neq("status", "paid")
    .neq("status", "refunded")
    .select("*")
    .maybeSingle();
  if (paidError) throw new DbError("mark paid", paidError);
  if (!paidRow) {
    const current = await findOrder(orderId); // another event was faster
    if (current) await alertSecondPayment(current, payment);
    return current?.status === "refunded" ? "refunded" : "paid";
  }
  console.log("payments: marked paid", { ...log, rowId: row.id });

  // finally: the payment is real, so Meta is told even when granting or recording access fails.
  // Only the event that marked the order paid gets here, so the team gets one alert per order.
  let result = null;
  try {
    result = await giveAccess(paidRow, log);
  } finally {
    await reportPurchase(payment, log, true);
    if (!result?.granted || result.emailed === false) await sendAccessAlert(paidRow);
    await alertDoubleOrder(paidRow);
    sendInvoiceLater(paidRow, payment); // last: everything above is more important
  }
  return "paid";
}

function isFullRefund(refund, payment, row) {
  if (typeof payment?.amount === "number" && typeof payment.amount_refunded === "number") {
    return payment.amount_refunded >= payment.amount;
  }
  if (payment?.refund_status) return payment.refund_status === "full";
  return typeof refund?.amount === "number" && refund.amount >= row.amount_paise;
}

// Handles one processed refund. Safe to call more than once. Throws DbError when the database fails.
export async function processRefund(refund, payment, event) {
  const orderId = payment?.order_id;
  const paymentId = payment?.id ?? refund?.payment_id;
  const log = { event, orderId, paymentId, refundId: refund?.id };

  let row = null;
  if (orderId) row = await findOrder(orderId);
  else if (paymentId) row = await findOrder(paymentId, "razorpay_payment_id");
  if (!row) {
    console.error("payments: no orders row for this refund", log);
    if (paymentId) {
      await alertOnce(`unknown-refund:${refund?.id ?? paymentId}`, {
        problem: "A refund arrived for an order that is not in our database. Nothing was changed.",
        subject: "Course alert: refund for an unknown order",
        orderId,
        paymentId,
        details: [["Amount refunded", rupees(refund?.amount)]],
        steps: ["Open the payment in Razorpay. If it was for the course, remove the buyer from the Drive folder by hand."],
      });
    }
    return;
  }

  if (!modeMatches(row)) {
    console.error("payments: the refunded order's mode does not match the Razorpay key", { ...log, rowId: row.id });
    await sendModeAlert(row, paymentId, "refund");
    return;
  }

  const isOrderPayment = row.status !== "paid" || !row.razorpay_payment_id || row.razorpay_payment_id === paymentId;

  // Razorpay also "refunds" money it only held and never took. The order was not paid with it.
  if (payment?.captured === false && !(row.status === "paid" && isOrderPayment)) {
    console.log("payments: refund of a payment that was never captured, nothing to do", { ...log, rowId: row.id });
    return;
  }

  if (!isFullRefund(refund, payment, row)) {
    await alertOnce(`partial:${refund?.id ?? paymentId}`, {
      problem: "A payment was partly refunded. The order stays as it is and access was not removed.",
      subject: `Course alert: partial refund: ${row.name}`,
      order: row,
      orderId: row.razorpay_order_id,
      paymentId,
      details: [["Amount refunded", rupees(refund?.amount)]],
      steps: ["If the buyer should lose access, refund the rest in Razorpay or remove them from the Drive folder by hand."],
    });
    return;
  }

  if (!isOrderPayment) {
    await alertOnce(`extra-refund:${paymentId}`, {
      problem: "The extra payment for this order was refunded. The order stays paid and access was not removed.",
      subject: `Course alert: extra payment refunded: ${row.name}`,
      order: row,
      orderId: row.razorpay_order_id,
      paymentId,
      details: [["Payment the order keeps", row.razorpay_payment_id]],
      steps: ["No action is needed if you refunded a double payment."],
    });
    return;
  }

  // Status first, access second: from here on neither the webhook nor the cron can give access.
  const fields = { status: "refunded" };
  if (row.status !== "refunded" && paymentId) fields.razorpay_payment_id = paymentId;
  const { data: refunded, error } = await getSupabase()
    .from("orders")
    .update(fields)
    .eq("id", row.id)
    .select("*")
    .maybeSingle();
  if (error) throw new DbError("mark refunded", error);
  console.log("payments: marked refunded", { ...log, rowId: row.id });

  const access = await removeFolderAccess(refunded ?? { ...row, ...fields });
  if (access === "failed") {
    await alertOnce(`not-removed:${row.razorpay_order_id}`, {
      problem: "The order was refunded, but the buyer's folder access could not be removed.",
      subject: `Course alert: remove access by hand: ${row.name}`,
      order: row,
      orderId: row.razorpay_order_id,
      paymentId,
      steps: ["Open the course folder in Google Drive and remove this buyer's email from the sharing list."],
    });
  }
}
