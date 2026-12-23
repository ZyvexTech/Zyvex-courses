// Razorpay webhook.
// Written as a web-standard handler (named POST export) so the body can be read
// as raw bytes with request.arrayBuffer(). With the classic (req, res) handler,
// Vercel's Node helpers consume the request stream before the handler runs.
import crypto from "node:crypto";
import { getSupabase } from "../lib/supabase.js";
import { grantAccess, sendAccessAlert } from "../lib/access.js";
import { sendPurchase } from "../lib/meta-capi.js";

const REQUIRED_ENV = ["RAZORPAY_WEBHOOK_SECRET", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"];

function reply(status, body) {
  return Response.json(body, { status });
}

function methodNotAllowed() {
  return Response.json(
    { error: "Method not allowed." },
    { status: 405, headers: { Allow: "POST" } }
  );
}

function isValidSignature(rawBody, signature, secret) {
  if (!signature) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Thrown for any failed database call, so the handler returns 500 and Razorpay retries.
class DbError extends Error {
  constructor(step, cause) {
    super(`database error: ${step}`);
    this.cause = cause;
  }
}

async function findOrder(supabase, razorpayOrderId) {
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .eq("razorpay_order_id", razorpayOrderId)
    .maybeSingle();
  if (error) throw new DbError("find order", error);
  return data;
}

// Reports the sale to Meta once per order. Never throws: a Meta or database problem here
// must not affect the payment, course access or the webhook's response.
async function reportPurchase(supabase, payment, log, justPaid) {
  try {
    // Read the row again: the other paid event may have sent the Purchase in the meantime.
    const row = await findOrder(supabase, payment.order_id);
    if (!row || row.meta_purchase_sent_at) return;
    // Column missing (migration 003 not run yet): only the event that marked the order paid sends.
    if (row.meta_purchase_sent_at === undefined && !justPaid) return;

    const result = await sendPurchase(row, payment);
    if (!result.sent) return;

    const { error } = await supabase
      .from("orders")
      .update({ meta_purchase_sent_at: new Date().toISOString() })
      .eq("id", row.id);
    if (error) throw new DbError("set meta_purchase_sent_at", error);
  } catch (err) {
    console.error("razorpay-webhook: could not finish the Meta Purchase", {
      ...log,
      error: err?.message,
      cause: err?.cause?.message,
    });
  }
}

async function handlePaid(supabase, event, payment) {
  const orderId = payment?.order_id;
  const paymentId = payment?.id;
  const log = { event, orderId, paymentId };

  if (!orderId) {
    console.error("razorpay-webhook: event has no order_id", log);
    return reply(200, { ok: true });
  }

  const row = await findOrder(supabase, orderId);
  if (!row) {
    console.error("razorpay-webhook: no orders row for this Razorpay order", log);
    return reply(200, { ok: true });
  }
  if (row.status === "paid") {
    try {
      // Already paid but access never recorded: try granting access again.
      if (!row.access_granted_at) {
        console.log("razorpay-webhook: paid without access, retrying grantAccess", { ...log, rowId: row.id });
        let retry;
        try {
          retry = await grantAccess(row);
        } catch (err) {
          console.error("razorpay-webhook: grantAccess failed", { ...log, rowId: row.id, error: err });
          return reply(200, { ok: true });
        }
        if (retry?.granted === true) {
          const { error: accessError } = await supabase
            .from("orders")
            .update({ access_granted_at: new Date().toISOString() })
            .eq("id", row.id);
          if (accessError) throw new DbError("set access_granted_at", accessError);
        }
      }
      return reply(200, { ok: true });
    } finally {
      await reportPurchase(supabase, payment, log, false);
    }
  }

  if (payment.amount !== row.amount_paise || payment.currency !== "INR") {
    console.error("razorpay-webhook: amount or currency mismatch, not marking paid", {
      ...log,
      rowId: row.id,
      paidAmount: payment.amount,
      expectedAmount: row.amount_paise,
      paidCurrency: payment.currency,
      expectedCurrency: "INR",
    });
    return reply(200, { ok: true });
  }

  // neq("status", "paid") makes this safe when payment.captured and order.paid
  // arrive at the same time: only one of them gets the row back.
  const { data: paidRow, error: paidError } = await supabase
    .from("orders")
    .update({ status: "paid", razorpay_payment_id: paymentId })
    .eq("id", row.id)
    .neq("status", "paid")
    .select("*")
    .maybeSingle();
  if (paidError) throw new DbError("mark paid", paidError);
  if (!paidRow) {
    return reply(200, { ok: true });
  }
  console.log("razorpay-webhook: marked paid", { ...log, rowId: row.id });

  // finally: the payment is real, so Meta is told even when granting or recording access fails.
  // Only the event that marked the order paid gets here, so the team gets one alert per order.
  let granted = false;
  try {
    let result;
    try {
      result = await grantAccess(paidRow);
    } catch (err) {
      console.error("razorpay-webhook: grantAccess failed", { ...log, rowId: row.id, error: err });
      return reply(200, { ok: true });
    }

    if (result?.granted === true) {
      granted = true;
      const { error: accessError } = await supabase
        .from("orders")
        .update({ access_granted_at: new Date().toISOString() })
        .eq("id", row.id);
      if (accessError) throw new DbError("set access_granted_at", accessError);
    }

    return reply(200, { ok: true });
  } finally {
    await reportPurchase(supabase, payment, log, true);
    if (!granted) await sendAccessAlert(paidRow);
  }
}

async function handleFailed(supabase, event, payment) {
  const orderId = payment?.order_id;
  const paymentId = payment?.id;
  const log = { event, orderId, paymentId };

  if (!orderId) {
    console.error("razorpay-webhook: event has no order_id", log);
    return reply(200, { ok: true });
  }

  const row = await findOrder(supabase, orderId);
  if (!row) {
    console.error("razorpay-webhook: no orders row for this Razorpay order", log);
    return reply(200, { ok: true });
  }
  if (row.status === "paid") {
    return reply(200, { ok: true });
  }

  const { error } = await supabase
    .from("orders")
    .update({ status: "failed", razorpay_payment_id: paymentId })
    .eq("id", row.id)
    .neq("status", "paid");
  if (error) throw new DbError("mark failed", error);

  console.log("razorpay-webhook: marked failed", { ...log, rowId: row.id });
  return reply(200, { ok: true });
}

export async function POST(request) {
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length) {
    console.error(`razorpay-webhook: missing environment variables: ${missing.join(", ")}`);
    return reply(500, { error: "Webhook is not configured." });
  }

  // Exact raw bytes, before any parsing.
  const rawBody = Buffer.from(await request.arrayBuffer());
  const signature = request.headers.get("x-razorpay-signature");
  if (!isValidSignature(rawBody, signature, process.env.RAZORPAY_WEBHOOK_SECRET)) {
    console.error("razorpay-webhook: missing or invalid signature");
    return reply(400, { error: "Invalid signature." });
  }

  let body;
  try {
    body = JSON.parse(rawBody.toString("utf8"));
  } catch {
    console.error("razorpay-webhook: signed body is not valid JSON");
    return reply(400, { error: "Invalid body." });
  }

  const event = body?.event;
  const payment = body?.payload?.payment?.entity;

  try {
    const supabase = getSupabase();
    switch (event) {
      case "payment.captured":
      case "order.paid":
        return await handlePaid(supabase, event, payment);
      case "payment.failed":
        return await handleFailed(supabase, event, payment);
      default:
        return reply(200, { ok: true, ignored: true });
    }
  } catch (err) {
    console.error("razorpay-webhook: error, Razorpay will retry", {
      event,
      orderId: payment?.order_id,
      paymentId: payment?.id,
      error: err,
    });
    return reply(500, { error: "Temporary error." });
  }
}

export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
