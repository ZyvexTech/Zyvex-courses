import Razorpay from "razorpay";
import { requireEnv } from "./env.js";

// Waits before the 2nd and 3rd attempt, plus a small random extra.
const RETRY_WAITS_MS = [500, 1200];
const RETRY_EXTRA_MS = 150;
const ATTEMPT_TIMEOUT_MS = 4000;
const TOTAL_TIMEOUT_MS = 7500; // all attempts and waits together, safely under 8 seconds

let client;

export function getRazorpay() {
  if (!client) {
    client = new Razorpay({
      key_id: requireEnv("RAZORPAY_KEY_ID"),
      key_secret: requireEnv("RAZORPAY_KEY_SECRET"),
    });
  }
  return client;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The Razorpay SDK has no timeout of its own.
async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Razorpay did not respond in time")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The SDK sets statusCode when Razorpay answered. Without one there was no answer: a network error or timeout.
function canRetry(err) {
  const status = err?.statusCode;
  return status === undefined || status === 429 || status >= 500;
}

// Creates a Razorpay order, trying again when Razorpay is busy or cannot be reached.
// Throws the last error when every attempt fails.
export async function createRazorpayOrder(params) {
  const razorpay = getRazorpay();
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;

  for (let attempt = 1; ; attempt += 1) {
    try {
      const timeout = Math.min(ATTEMPT_TIMEOUT_MS, deadline - Date.now());
      return await withTimeout(razorpay.orders.create(params), timeout);
    } catch (err) {
      const wait = RETRY_WAITS_MS[attempt - 1] + Math.random() * RETRY_EXTRA_MS; // NaN after the last attempt
      if (!canRetry(err) || !(Date.now() + wait < deadline)) throw err;
      console.warn("create-order: retrying Razorpay", {
        attempt: attempt + 1,
        status: err?.statusCode ?? "no response",
      });
      await sleep(wait);
    }
  }
}
