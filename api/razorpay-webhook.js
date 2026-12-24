// Razorpay webhook.
// Written as a web-standard handler (named POST export) so the body can be read
// as raw bytes with request.arrayBuffer(). With the classic (req, res) handler,
// Vercel's Node helpers consume the request stream before the handler runs.
import crypto from "node:crypto";
import { getSupabase } from "./_lib/supabase.js";
import { processPaid, processRefund } from "./_lib/payments.js";
import { DbError, findOrder } from "./_lib/orders.js";
import { safeText } from "./_lib/log.js";

// RAZORPAY_KEY_ID tells test and live apart (see _lib/mode.js).
const REQUIRED_ENV = ["RAZORPAY_WEBHOOK_SECRET", "RAZORPAY_KEY_ID", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"];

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

async function handleFailed(event, payment) {
  const orderId = payment?.order_id;
  const paymentId = payment?.id;
  const log = { event, orderId, paymentId };

  if (!orderId) {
    console.error("razorpay-webhook: event has no order_id", log);
    return reply(200, { ok: true });
  }

  const row = await findOrder(orderId);
  if (!row) {
    console.error("razorpay-webhook: no orders row for this Razorpay order", log);
    return reply(200, { ok: true });
  }
  if (row.status === "paid" || row.status === "refunded") {
    return reply(200, { ok: true });
  }

  const { error } = await getSupabase()
    .from("orders")
    .update({ status: "failed", razorpay_payment_id: paymentId })
    .eq("id", row.id)
    .neq("status", "paid")
    .neq("status", "refunded");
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
    switch (event) {
      case "payment.captured":
      case "order.paid":
        await processPaid(payment, event);
        return reply(200, { ok: true });
      case "payment.failed":
        return await handleFailed(event, payment);
      case "refund.processed":
        await processRefund(body.payload?.refund?.entity, payment, event);
        return reply(200, { ok: true });
      default:
        return reply(200, { ok: true, ignored: true });
    }
  } catch (err) {
    console.error("razorpay-webhook: error, Razorpay will retry", {
      event,
      orderId: payment?.order_id,
      paymentId: payment?.id,
      error: safeText(err?.message),
    });
    return reply(500, { error: "Temporary error." });
  }
}

export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
