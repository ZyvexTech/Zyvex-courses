// The invoice PDF that every buyer gets in a separate email.
// Invoices are extra: nothing here throws, and no payment, access, email, WhatsApp message or Meta event waits for them.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { waitUntil } from "@vercel/functions";
import { getSupabase } from "./supabase.js";
import { sendEmail } from "./mail.js";
import { invoiceEmail } from "./email-templates.js";
import { alertOnce, sendTeamAlert } from "./alerts.js";
import { requireEnv } from "./env.js";
import { googleError } from "./google.js";
import { modeMatches } from "./mode.js";
import { DbError, findOrder } from "./orders.js";
import { fetchOrderPayments } from "./razorpay.js";
import { safeText } from "./log.js";

const EMAIL_TIMEOUT_MS = 10000;
// Longer than a function can run, so a claim this old means that the server stopped before it finished.
const CLAIM_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RETRY_DAYS = 3;
const MAX_ORDERS_PER_RUN = 5;

const METHODS = {
  upi: "UPI",
  card: "Card",
  netbanking: "Net banking",
  wallet: "Wallet",
  emi: "EMI",
  cardless_emi: "EMI",
  paylater: "Pay later",
};

const DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

// INVOICE_FROM as a time in milliseconds. Null when it is missing or not valid: then there are no invoices.
function invoiceFrom() {
  const value = process.env.INVOICE_FROM?.trim();
  if (!value) return null;
  const day = DATE_TIME_RE.exec(value)?.[1];
  const time = Date.parse(value);
  // The last check refuses days that do not exist, such as 31 February.
  if (day && !Number.isNaN(time) && new Date(`${day}T00:00:00Z`).toJSON()?.startsWith(day)) return time;
  console.error("invoices: INVOICE_FROM is not a valid date and time with a time zone, no invoices are sent");
  return null;
}

// The first two codes come from Postgres, the others from the Supabase API.
function isNotInstalled(error) {
  return ["42P01", "42883", "PGRST202", "PGRST205"].includes(error?.code);
}

function check(error, step) {
  if (!error) return;
  if (isNotInstalled(error)) throw new Error("there is no invoices table or function. Run migration 013.");
  throw new DbError(step, error);
}

async function findInvoice(orderId) {
  const { data, error } = await getSupabase().from("invoices").select("*").eq("order_id", orderId).maybeSingle();
  check(error, "find invoice");
  return data;
}

async function updateInvoice(id, fields, step) {
  const { error } = await getSupabase().from("invoices").update(fields).eq("id", id);
  check(error, step);
}

// Creates the invoice. The database function gives it the next number, or returns the one another run just created.
async function issueInvoice(order, eventPayment) {
  // A second payment for the same order is not the one on the invoice.
  let payment = eventPayment?.id === order.razorpay_payment_id ? eventPayment : null;
  if (!payment) {
    const payments = await fetchOrderPayments(order.razorpay_order_id);
    payment = payments?.find((p) => p.id === order.razorpay_payment_id);
  }
  if (!payment) throw new Error("the payment could not be read from Razorpay");
  if (payment.status === "refunded") throw new Error("the payment is refunded in Razorpay");
  if (payment.amount !== order.amount_paise) throw new Error("the paid amount is not the amount of the order");

  const { data, error } = await getSupabase().rpc("issue_invoice", {
    p_order_id: order.id,
    p_payment_method: METHODS[payment.method] ?? "Online",
    p_paid_at: new Date(payment.created_at * 1000).toISOString(),
  });
  check(error, "issue invoice");
  console.log("invoices: created", { rowId: order.id, number: data.number });
  return data;
}

// Only one caller gets the invoice back, even when webhooks and the cron run at the same moment. The others get null.
async function claimInvoice(invoice) {
  const now = Date.now();
  const { data, error } = await getSupabase()
    .from("invoices")
    .update({
      email_status: "sending",
      email_attempts: invoice.email_attempts + 1,
      email_claimed_at: new Date(now).toISOString(),
    })
    .eq("id", invoice.id)
    .is("email_sent_at", null)
    .eq("email_attempts", invoice.email_attempts) // changed: another caller was faster
    .lt("email_attempts", MAX_ATTEMPTS)
    .or(`email_status.neq.sending,email_claimed_at.lt."${new Date(now - CLAIM_MS).toISOString()}"`)
    .select("*")
    .maybeSingle();
  check(error, "claim the invoice email");
  return data;
}

// Such as 30 Dec 2026, in India time.
function indiaDate(value) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric",
  }).formatToParts(new Date(value));
  const part = (type) => parts.find((p) => p.type === type).value;
  return `${part("day")} ${part("month")} ${part("year")}`;
}

let files;

// The fonts and the logo are added to each function by includeFiles in vercel.json.
async function readFiles() {
  if (!files) {
    const read = (file) => readFile(path.join(process.cwd(), file));
    const [regular, medium, semibold, logo] = await Promise.all([
      read("api/_lib/invoice-fonts/Inter-Regular.otf"),
      read("api/_lib/invoice-fonts/Inter-Medium.otf"),
      read("api/_lib/invoice-fonts/Inter-SemiBold.otf"),
      read("img/logo-horizontal-black-text.png"),
    ]);
    files = { fonts: { regular, medium, semibold }, logo };
  }
  return files;
}

// Everything comes from the saved row, so the same invoice always shows the same details.
async function createPdf(invoice) {
  // Loaded only here: a problem with the PDF library must not stop the webhook or the cron from starting.
  const { drawInvoice } = await import("./draw-invoice.js");
  return drawInvoice(
    {
      number: invoice.number,
      invoiceDate: indiaDate(invoice.issued_at),
      paymentDate: indiaDate(invoice.paid_at),
      method: invoice.payment_method,
      name: invoice.name,
      email: invoice.email,
      phone: invoice.phone,
      pricePaise: invoice.price_paise,
      discountPaise: invoice.discount_paise,
      paymentId: invoice.razorpay_payment_id,
      orderId: invoice.razorpay_order_id,
    },
    await readFiles()
  );
}

function canGetInvoice(order, from) {
  return order?.status === "paid" && modeMatches(order) && Date.parse(order.created_at) >= from;
}

// Creates the invoice if there is none, and sends it once. Safe to repeat. Never throws. True when it was sent now.
async function sendInvoice(orderId, payment) {
  let claimed;
  try {
    const from = invoiceFrom();
    if (from === null) return false;
    const order = await findOrder(orderId, "id");
    if (!canGetInvoice(order, from)) return false;

    const invoice = (await findInvoice(orderId)) ?? (await issueInvoice(order, payment));
    if (invoice.email_sent_at) return false;
    claimed = await claimInvoice(invoice);
    if (!claimed) return false; // another caller is sending it, or has sent it

    const content = await createPdf(claimed);
    const email = {
      from: requireEnv("MAIL_FROM"),
      ...invoiceEmail({ name: claimed.name, number: claimed.number, supportWhatsapp: requireEnv("SUPPORT_WHATSAPP") }),
      attachments: [{ filename: `Zyvex-Invoice-${claimed.number}.pdf`, contentType: "application/pdf", content }],
      timeoutMs: EMAIL_TIMEOUT_MS,
    };

    // Read last: it may have been refunded a moment ago.
    const current = await findOrder(orderId, "id");
    if (!canGetInvoice(current, from)) {
      await updateInvoice(claimed.id, { email_status: "pending" }, "email_status");
      return false;
    }
    await sendEmail({ ...email, to: current.email });
  } catch (err) {
    console.error("invoices: could not send the invoice", { rowId: orderId, error: safeText(googleError(err).message) });
    // If this fails too, the claim runs out by itself.
    if (claimed) await saveQuietly(claimed.id, { email_status: "failed" });
    return false;
  }

  console.log("invoices: invoice sent", { rowId: orderId, number: claimed.number });
  const sent = { email_status: "sent", email_sent_at: new Date().toISOString() };
  // Tried twice: without this record the cron would send the invoice again.
  if (!(await saveQuietly(claimed.id, sent))) await saveQuietly(claimed.id, sent);
  return true;
}

async function saveQuietly(id, fields) {
  try {
    await updateInvoice(id, fields, Object.keys(fields).join(", "));
    return true;
  } catch (err) {
    console.error("invoices: could not save the invoice", { invoiceId: id, error: safeText(err?.message) });
    return false;
  }
}

// Call it after access was tried. Nothing waits for it: Vercel lets it finish after the response. Never throws.
// payment: the Razorpay payment from the event.
export function sendInvoiceLater(order, payment) {
  try {
    waitUntil(sendInvoice(order.id, payment));
  } catch (err) {
    console.error("invoices: could not start", { rowId: order.id, error: safeText(err?.message) });
  }
}

// Tells the team once that an invoice was not sent and is not tried again.
async function alertNotSent(orderId) {
  const order = await findOrder(orderId, "id");
  if (order?.status !== "paid") return;
  const invoice = await findInvoice(orderId);
  const alert = {
    problem: "A buyer has paid but did not get the invoice email. It is not tried again automatically.",
    subject: `Course alert: invoice not sent: ${order.name}`,
    order,
    orderId: order.razorpay_order_id,
    paymentId: order.razorpay_payment_id,
    details: [["Invoice number", invoice?.number ?? "none, the invoice could not be created"]],
    steps: [
      "Payment and course access are not affected by this.",
      "Search the Vercel logs for \"invoices:\" to find the reason, and fix it.",
      ...(invoice
        ? [
            "In Supabase, open the invoices table, find this invoice number and set email_attempts to 0 and alert_sent_at to NULL.",
            "If the order is less than 3 days old, the invoice is then sent automatically, normally within 30 minutes.",
          ]
        : []),
    ],
  };
  if (!invoice) {
    await alertOnce(`invoice:${order.id}`, alert); // invoice_queue in migration 013 looks for this key
    return;
  }

  // Marked before sending, so two cron runs cannot both send the alert.
  const { data: marked, error } = await getSupabase()
    .from("invoices")
    .update({ alert_sent_at: new Date().toISOString() })
    .eq("id", invoice.id)
    .is("alert_sent_at", null)
    .is("email_sent_at", null)
    .select("id")
    .maybeSingle();
  check(error, "mark the invoice alert");
  if (marked && !(await sendTeamAlert(alert))) await saveQuietly(invoice.id, { alert_sent_at: null });
}

// Used by the cron: missing invoices, and invoice emails that failed. Starts nothing new after stopAt. Never throws.
// mode undefined: the mode column does not exist (migration 005 not run), and then neither do invoices.
export async function retryInvoices(mode, stopAt) {
  let tried = 0;
  let sent = 0;
  try {
    const from = invoiceFrom();
    if (from === null || mode === undefined) return;
    const now = Date.now();
    const { data: queue, error } = await getSupabase().rpc("invoice_queue", {
      p_mode: mode,
      p_from: new Date(from).toISOString(),
      p_retry_from: new Date(now - RETRY_DAYS * 24 * 60 * 60 * 1000).toISOString(),
      p_max_attempts: MAX_ATTEMPTS,
      p_limit: MAX_ORDERS_PER_RUN,
      p_now: new Date(now).toISOString(),
    });
    check(error, "read the invoice queue");
    for (const { order_id: orderId, give_up: giveUp } of queue) {
      if (Date.now() > stopAt) break;
      if (giveUp) {
        await alertNotSent(orderId);
        continue;
      }
      tried += 1;
      if (await sendInvoice(orderId)) sent += 1;
    }
  } catch (err) {
    console.error("invoices: retry stopped", { tried, sent, error: safeText(err?.message) });
    return;
  }
  if (tried) console.log("invoices: retried", { tried, sent });
}
