// Razorpay sends the buyer here after paying inside the Instagram or Facebook browser (callback_url).
// In other browsers checkout.js calls it after a payment with a private offer, and gets JSON: { result }.
// It checks the signature and the paid amount, and sends the buyer back to /checkout.
// It never marks an order paid or gives access. Only api/razorpay-webhook.js does that.
// Never put the buyer's name, email or phone in the URL, and never log them.
import crypto from "node:crypto";
import { findOrder } from "./_lib/orders.js";
import { offerProblem, useOffer } from "./_lib/offers.js";
import { fetchOrderPayments } from "./_lib/razorpay.js";
import { safeText } from "./_lib/log.js";

const ORDER_ID_RE = /^order_[A-Za-z0-9]{10,30}$/;
const CHECK_TIMEOUT_MS = 2500; // one look at the database and Razorpay, while the buyer is waiting
const OFFER_WAIT_MS = 6000; // offer orders only: time for Razorpay to finish taking the money

// Always our own /checkout page. 303 turns Razorpay's POST into a normal page load.
function backToCheckout(query) {
  return new Response(null, {
    status: 303,
    headers: { Location: `/checkout?${query}`, "Cache-Control": "no-store" },
  });
}

function methodNotAllowed() {
  return Response.json(
    { error: "Method not allowed." },
    { status: 405, headers: { Allow: "POST" } }
  );
}

function isValidSignature(orderId, paymentId, signature, secret) {
  const expected = crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// The value of promise, or fallback when it takes longer than ms.
async function within(promise, ms, fallback) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms, fallback);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// "success": the payment fits the order.
// "check": it does not (another amount, or an offer that had ended or was used). No access will be given.
// "unsure": the database or Razorpay did not answer in time.
async function comparePayment(orderId, paymentId) {
  const stopAt = Date.now() + OFFER_WAIT_MS;
  for (;;) {
    const lookup = Promise.all([findOrder(orderId), fetchOrderPayments(orderId)]);
    const [order, payments] = await within(lookup, CHECK_TIMEOUT_MS, []);
    const payment = payments?.find((p) => p.id === paymentId);
    if (order && payment) {
      if (payment.amount !== order.amount_paise || payment.currency !== "INR") return "check";
      if (!order.offer_id || order.status === "paid") return "success";
      if (order.status === "refunded") return "check";
      // The money is taken: use the offer now, so two orders paid with one offer cannot both be told it worked.
      const captured = payment.status === "captured";
      if (await (captured ? useOffer : offerProblem)(order, payment)) return "check";
      if (captured) return "success";
    }
    if (!order?.offer_id || Date.now() > stopAt) return "unsure";
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

export async function POST(request) {
  const wantsJson = request.headers.get("accept") === "application/json";
  const answer = (result, query) =>
    wantsJson ? Response.json({ result }, { headers: { "Cache-Control": "no-store" } }) : backToCheckout(query);

  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret) {
    console.error("payment-return: missing environment variable: RAZORPAY_KEY_SECRET");
    return answer("failed", "payment=failed");
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    console.error("payment-return: body is not form data");
    return answer("failed", "payment=failed");
  }

  const field = (name) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
  };
  const orderId = field("razorpay_order_id");
  const paymentId = field("razorpay_payment_id");
  const signature = field("razorpay_signature");

  // A failed payment has error fields and no signature.
  if (!signature) {
    console.log("payment-return: payment not completed");
    return answer("failed", "payment=failed");
  }
  if (!ORDER_ID_RE.test(orderId) || !paymentId || !isValidSignature(orderId, paymentId, signature, secret)) {
    console.error("payment-return: invalid order ID or signature");
    return answer("failed", "payment=failed");
  }

  let result = "unsure";
  try {
    result = await within(comparePayment(orderId, paymentId), OFFER_WAIT_MS + CHECK_TIMEOUT_MS, "unsure");
  } catch (err) {
    console.error("payment-return: could not compare the payment", { orderId, error: safeText(err?.message) });
  }
  if (result === "check") {
    console.error("payment-return: the payment does not match the order", { orderId, paymentId });
    // Money was taken, so never "failed", which would invite a second payment.
    return answer(result, "payment=check");
  }
  // sure=0: checkout.js does not promise access for an offer order. Other orders continue as normal.
  return answer(result, `payment=success&order=${orderId}${result === "unsure" ? "&sure=0" : ""}`);
}

export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
