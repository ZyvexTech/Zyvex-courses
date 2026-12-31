// Vercel Cron: checkouts that never finished. Asks Razorpay first: a paid one is processed like in the webhook,
// an unpaid one is marked 'dropped'.
// Then retries course access and access emails for paid orders that did not get them.
// Then retries the Meta Purchase for live orders that Meta did not accept the first time.
// Then sends the WhatsApp reminders and offers, and deletes old checkout leads.
// Then makes missing invoices and sends invoice emails that failed.
// Last, sends the payment reminder emails. They come last so that nothing waits for them.
// Web-standard handler (named GET export), the same style as api/razorpay-webhook.js.
import { getSupabase } from "./_lib/supabase.js";
import { EMAIL_PENDING, grantAccess, isSetupAccessError, isTemporaryAccessError, sendAccessAlert } from "./_lib/access.js";
import { processPaid, processRefund, reportPurchase, sendCourseLinkLater, sendModeAlert } from "./_lib/payments.js";
import { deleteOldLeads, sendCheckoutMessages } from "./_lib/whatsapp-orders.js";
import { retryInvoices } from "./_lib/invoices.js";
import { sendPaymentEmails } from "./_lib/payment-email.js";
import { fetchOrderPayments } from "./_lib/razorpay.js";
import { filterByMode, hasModeColumn, serverMode } from "./_lib/mode.js";
import { isAuthorized } from "./_lib/cron-auth.js";
import { dbCode, safeText } from "./_lib/log.js";

const DROP_AFTER_MINUTES = 30;
const MAX_ROWS = 500;
const UPDATE_BATCH = 100; // keeps the id list in each update request short
const RAZORPAY_BATCH = 5; // orders asked about at the same time

const ACCESS_WAIT_MINUTES = 10; // leaves time for the webhook, or for someone editing the row
const ACCESS_RETRY_DAYS = 3; // Google 5xx, rate limits and network errors
const SETUP_RETRY_DAYS = 14; // Google login, missing settings and access emails: someone has to fix these first
const MAX_ACCESS_RETRIES = 5;

const META_RETRY_DAYS = 7; // Meta refuses older events
const META_WAIT_MINUTES = 10; // leaves time for the webhook to send it
const MAX_META_RETRIES = 5;
const CRON_EVERY_MS = 15 * 60 * 1000; // the schedule in vercel.json

// No new work starts after this, so the run ends well before Vercel stops the function. The rest waits for the next run.
const CHECK_BUDGET_MS = 25 * 1000;
const RETRY_BUDGET_MS = 60 * 1000;
const META_BUDGET_MS = 20 * 1000;
const WHATSAPP_BUDGET_MS = 40 * 1000;
const INVOICE_BUDGET_MS = 20 * 1000;
const PAYMENT_EMAIL_BUDGET_MS = 20 * 1000;

function reply(status, body, headers) {
  return Response.json(body, { status, headers });
}

function methodNotAllowed() {
  return reply(405, { error: "Method not allowed." }, { Allow: "GET" });
}

function minutesAgo(minutes) {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

// Paid orders to retry. access_error NULL (never tried, or fixed by hand) comes first, then errors that can go
// away. Everything else, such as no_google_account, waits for someone to set access_error to NULL.
// Last: orders whose folder is shared but whose access email was not sent.
async function findAccessRetries(supabase, mode) {
  const paid = () =>
    filterByMode(
      supabase.from("orders").select("*").eq("status", "paid").lt("updated_at", minutesAgo(ACCESS_WAIT_MINUTES)),
      mode
    );
  const waiting = () => paid().is("access_granted_at", null);
  // The payment time is not stored. created_at is always before it, so a retry never goes past the limit.
  const setupLimit = minutesAgo(SETUP_RETRY_DAYS * 24 * 60);
  const temporaryLimit = Date.now() - ACCESS_RETRY_DAYS * 24 * 60 * 60 * 1000;

  const read = async (query) => {
    const { data, error } = await query.order("updated_at", { ascending: true }).limit(MAX_ROWS);
    if (error) throw error;
    return data;
  };
  const [untried, driveErrors, notConfigured, noEmail] = await Promise.all([
    read(waiting().is("access_error", null)),
    read(waiting().like("access_error", "drive %").gt("created_at", setupLimit)),
    read(waiting().eq("access_error", "not_configured").gt("created_at", setupLimit)),
    read(paid().is("access_email_sent_at", null).in("access_error", EMAIL_PENDING).gt("created_at", setupLimit)),
  ]);

  const retryable = driveErrors.filter(
    (row) =>
      isSetupAccessError(row.access_error) ||
      (isTemporaryAccessError(row.access_error) && Date.parse(row.created_at) > temporaryLimit)
  );
  return [
    ...[...untried, ...retryable, ...notConfigured].slice(0, MAX_ACCESS_RETRIES),
    ...noEmail.slice(0, MAX_ACCESS_RETRIES),
  ];
}

// Never throws: a problem here must not affect the dropped-order work or its response.
async function retryAccess(supabase, mode) {
  let tried = 0;
  let granted = 0;
  const stopAt = Date.now() + RETRY_BUDGET_MS;
  try {
    for (const row of await findAccessRetries(supabase, mode)) {
      if (Date.now() > stopAt) break;
      tried += 1;
      try {
        const result = await grantAccess(row); // clears access_error when everything succeeds
        sendCourseLinkLater(row, result);
        if (result.granted) {
          granted += 1;
          if (!row.access_granted_at) {
            const { error } = await supabase
              .from("orders")
              .update({ access_granted_at: new Date().toISOString() })
              .eq("id", row.id);
            if (error) {
              console.error("cron-dropped: could not save access_granted_at", { rowId: row.id, code: dbCode(error) });
            }
          }
          if (result.emailed !== false) continue;
        }
      } catch (err) {
        const message = safeText(err?.message ?? err);
        console.error("cron-dropped: grantAccess failed", { rowId: row.id, error: message });
        // Save a reason, or this row would be tried and alerted again on every run.
        await supabase.from("orders").update({ access_error: `unexpected: ${message}`.slice(0, 200) }).eq("id", row.id);
      }
      // A failed manual fix gets a new alert. Any other retry only if its first alert was never sent.
      if (row.access_error === null) await sendAccessAlert(row, { again: true });
      else if (row.access_alert_sent_at === null) await sendAccessAlert(row);
    }
  } catch (err) {
    console.error("cron-dropped: access retry failed", { tried, granted, code: dbCode(err) });
    return;
  }
  if (tried) console.log("cron-dropped: access retried", { tried, granted });
}

// Paid orders of the other mode never get access from this server. The team is told once per order. Never throws.
async function reportOtherMode(supabase, mode) {
  if (mode === undefined) return;
  const query = supabase
    .from("orders")
    .select("*")
    .eq("status", "paid")
    .is("access_granted_at", null)
    .is("access_alert_sent_at", null);
  const { data, error } = await filterByMode(query, mode === "live" ? "test" : "live").limit(MAX_ACCESS_RETRIES);
  if (error) {
    console.error("cron-dropped: could not read orders of the other mode", { code: dbCode(error) });
    return;
  }
  for (const row of data) await sendModeAlert(row);
}

// Sends the Purchase again for paid live orders that Meta did not get. The event ID is the same as the first time.
// Runs last and never throws: a problem with Meta must not affect orders, access or the response.
async function retryMetaPurchases(supabase, mode) {
  if (mode !== "live") return; // test orders, or no mode column to tell them apart
  let tried = 0;
  let sent = 0;
  try {
    const { data: rows, error } = await supabase
      .from("orders")
      .select("id,created_at,razorpay_order_id,razorpay_payment_id")
      .eq("mode", "live")
      .eq("status", "paid")
      .is("meta_purchase_sent_at", null)
      .not("razorpay_order_id", "is", null)
      .not("razorpay_payment_id", "is", null)
      .gt("created_at", minutesAgo(META_RETRY_DAYS * 24 * 60))
      .order("created_at", { ascending: true })
      .limit(MAX_ROWS);
    if (error) throw error;

    // Each run starts further down the list, so orders that Meta keeps refusing cannot block the others.
    const start = rows.length > MAX_META_RETRIES ? (Math.floor(Date.now() / CRON_EVERY_MS) * MAX_META_RETRIES) % rows.length : 0;
    const batch = [...rows.slice(start), ...rows.slice(0, start)].slice(0, MAX_META_RETRIES);
    const stopAt = Date.now() + META_BUDGET_MS;
    for (const row of batch) {
      if (Date.now() > stopAt) break;
      const payments = await fetchOrderPayments(row.razorpay_order_id);
      const payment = payments?.find((p) => p.id === row.razorpay_payment_id);
      if (payment && payment.status !== "captured") continue; // refunded, and the webhook missed it
      // The payment time is not stored. If Razorpay cannot give it, the order's created time is the closest.
      const paidAt = payment?.created_at ?? Math.floor(Date.parse(row.created_at) / 1000);
      if (paidAt * 1000 > Date.now() - META_WAIT_MINUTES * 60 * 1000) continue;
      tried += 1;
      const log = { event: "cron", orderId: row.razorpay_order_id, paymentId: row.razorpay_payment_id };
      if (await reportPurchase({ order_id: row.razorpay_order_id, created_at: paidAt }, log, false)) sent += 1;
    }
  } catch (err) {
    console.error("cron-dropped: Meta retry failed", { tried, sent, code: dbCode(err) });
    return;
  }
  if (tried) console.log("cron-dropped: Meta Purchase retried", { tried, sent });
}

// Asks Razorpay about one unfinished order, in case the webhook missed its payment.
// Returns "drop" (not paid), "leave" (try again next run), "unreachable" or "recovered".
async function checkWithRazorpay(row, payments) {
  if (payments === null) return "unreachable";
  const own = payments.map((payment) => ({ ...payment, order_id: row.razorpay_order_id }));
  try {
    const captured = own.filter((payment) => payment.status === "captured");
    if (captured.length) {
      let outcome;
      for (const payment of captured) {
        const result = await processPaid(payment, "cron");
        if (outcome !== "paid") outcome = result;
      }
      // The team was alerted about a wrong amount or an ended offer.
      return outcome === "wrong_amount" || outcome === "offer_ended" ? "drop" : "recovered";
    }
    const refunded = own.find((payment) => payment.status === "refunded" && payment.captured !== false);
    if (refunded) {
      await processRefund(null, refunded, "cron");
      return "recovered";
    }
    // Authorized: the buyer has paid and Razorpay is about to take the money.
    return own.some((payment) => payment.status === "authorized") ? "leave" : "drop";
  } catch (err) {
    console.error("cron-dropped: could not process a missed payment", { rowId: row.id, error: safeText(err?.message) });
    return "leave";
  }
}

// Returns the ids that can be marked dropped, and how many missed payments were processed.
async function sortCandidates(candidates) {
  const ids = candidates.filter((row) => !row.razorpay_order_id).map((row) => row.id); // never reached Razorpay
  const withOrder = candidates.filter((row) => row.razorpay_order_id);
  const stopAt = Date.now() + CHECK_BUDGET_MS;
  let recovered = 0;
  for (let i = 0; i < withOrder.length && Date.now() < stopAt; i += RAZORPAY_BATCH) {
    const batch = withOrder.slice(i, i + RAZORPAY_BATCH);
    const payments = await Promise.all(batch.map((row) => fetchOrderPayments(row.razorpay_order_id)));
    let unreachable = false;
    for (const [index, row] of batch.entries()) {
      const result = await checkWithRazorpay(row, payments[index]);
      if (result === "drop") ids.push(row.id);
      if (result === "recovered") recovered += 1;
      if (result === "unreachable") unreachable = true;
    }
    if (unreachable) break; // Razorpay is busy or down: leave the rest for the next run
  }
  return { ids, recovered };
}

export async function GET(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error("cron-dropped: missing environment variable: CRON_SECRET");
    return reply(500, { error: "Cron is not configured." });
  }
  if (!isAuthorized(request.headers.get("authorization"), secret)) {
    return reply(401, { error: "Unauthorized." });
  }
  if (!serverMode()) {
    console.error("cron-dropped: RAZORPAY_KEY_ID is missing or is not a Razorpay key");
    return reply(500, { error: "Cron is not configured." });
  }

  let checked = 0;
  let dropped = 0;
  let recovered = 0;
  let mode;

  try {
    const supabase = getSupabase();
    // Only orders of this server's mode: Razorpay cannot answer for the others with this key.
    mode = (await hasModeColumn(supabase)) ? serverMode() : undefined;

    const { data: candidates, error: findError } = await filterByMode(
      supabase.from("orders").select("id,razorpay_order_id").eq("status", "started").lt("created_at", minutesAgo(DROP_AFTER_MINUTES)),
      mode
    )
      .order("created_at", { ascending: true })
      .limit(MAX_ROWS);
    if (findError) throw findError;
    checked = candidates.length;

    // Only rows still 'started' change, so a row paid in the meantime is never touched.
    const sorted = await sortCandidates(candidates);
    const ids = sorted.ids;
    recovered = sorted.recovered;
    for (let i = 0; i < ids.length; i += UPDATE_BATCH) {
      const { data, error } = await supabase
        .from("orders")
        .update({ status: "dropped" })
        .in("id", ids.slice(i, i + UPDATE_BATCH))
        .eq("status", "started")
        .select("id");
      if (error) throw error;
      dropped += data.length;
    }
  } catch (err) {
    console.error("cron-dropped: database error", {
      checked,
      dropped,
      code: dbCode(err),
    });
    return reply(500, { error: "Temporary error." });
  }

  console.log("cron-dropped: done", { checked, dropped, recovered });

  await retryAccess(getSupabase(), mode);
  await reportOtherMode(getSupabase(), mode);
  await retryMetaPurchases(getSupabase(), mode);

  const sent = await sendCheckoutMessages(Date.now() + WHATSAPP_BUDGET_MS);
  const { checkout_reminder: reminded, offer_200_off: offered, leads: remindedLeads } = sent;
  if (reminded || offered || remindedLeads) {
    console.log("cron-dropped: WhatsApp messages sent", { reminded, offered, remindedLeads });
  }
  await deleteOldLeads();
  await retryInvoices(mode, Date.now() + INVOICE_BUDGET_MS);
  await sendPaymentEmails(mode, Date.now() + PAYMENT_EMAIL_BUDGET_MS);
  return reply(200, { checked, dropped, reminded, offered, remindedLeads, recovered });
}

export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
