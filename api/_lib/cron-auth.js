// Vercel sends "Authorization: Bearer <CRON_SECRET>" with every cron call.
import crypto from "node:crypto";

export function isAuthorized(header, secret) {
  if (!header) return false;
  const a = Buffer.from(header, "utf8");
  const b = Buffer.from(`Bearer ${secret}`, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
