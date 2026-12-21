import Razorpay from "razorpay";
import { requireEnv } from "./env.js";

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
