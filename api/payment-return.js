// Razorpay sends the buyer here after paying inside the Instagram or Facebook browser (callback_url).
// It only checks the signature and sends the buyer back to /checkout.
// It never marks an order paid or gives access. Only api/razorpay-webhook.js does that.
// Never put the buyer's name, email or phone in the URL, and never log them.
import crypto from "node:crypto";

const ORDER_ID_RE = /^order_[A-Za-z0-9]{10,30}$/;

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

export async function POST(request) {
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret) {
    console.error("payment-return: missing environment variable: RAZORPAY_KEY_SECRET");
    return backToCheckout("payment=failed");
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    console.error("payment-return: body is not form data");
    return backToCheckout("payment=failed");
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
    return backToCheckout("payment=failed");
  }
  if (!ORDER_ID_RE.test(orderId) || !paymentId || !isValidSignature(orderId, paymentId, signature, secret)) {
    console.error("payment-return: invalid order ID or signature");
    return backToCheckout("payment=failed");
  }

  return backToCheckout(`payment=success&order=${orderId}`);
}

export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
