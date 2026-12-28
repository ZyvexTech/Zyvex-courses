// Private discount offers for people who left the checkout without paying.
// The link holds a random token. Only its SHA-256 hash is saved. Never log the token or put it in an error message.
import crypto from "node:crypto";
import { getSupabase } from "./supabase.js";
import { DbError, findOrder } from "./orders.js";
import { filterByMode, orderMode, serverMode } from "./mode.js";
import { normalizePhone } from "./phone.js";
import { getPrice } from "./price.js";
import { dbCode } from "./log.js";

const OFFER_CODE = "SETUP200"; // also shown in checkout.html
const AMOUNT_OFF_PAISE = 20000;
const OFFER_MS = 6 * 60 * 60 * 1000;
const START_WITHIN_MS = 30 * 24 * 60 * 60 * 1000; // an offer not started by then is dead
// A buyer who opened Razorpay in time can finish this long after the offer ended.
// checkout.js closes the Razorpay window a little earlier (OFFER_EXTRA_MS there).
const PAY_GRACE_MS = 15 * 60 * 1000;

const SITE_URL = "https://build.zyvextech.co";
const LINK_TAGS = { utm_source: "whatsapp", utm_medium: "reminder", utm_campaign: "setup200" };
const TOKEN_RE = /^[0-9a-f]{64}$/;

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// 42P01 comes from Postgres, PGRST205 from the Supabase API.
function isMissingTable(error) {
  return error?.code === "42P01" || error?.code === "PGRST205";
}

function offerLink(token) {
  const preview = process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL;
  const site = preview ? `https://${preview}` : SITE_URL;
  return `${site}/checkout?${new URLSearchParams({ offer: token, ...LINK_TAGS })}`;
}

async function hasPaidOrder(mode, column, values) {
  const query = getSupabase().from("orders").select("id").eq("status", "paid").in(column, values);
  const { data, error } = await filterByMode(query, mode).limit(1);
  if (error) throw new DbError(`find paid order by ${column}`, error);
  return data.length > 0;
}

// The same person can have paid with the phone number, with the email of the unpaid order, or with the email typed now.
async function hasPaid(mode, phone, emails) {
  const wanted = [...new Set(emails.filter(Boolean))];
  const found = await Promise.all([
    hasPaidOrder(mode, "phone", [phone]),
    wanted.length ? hasPaidOrder(mode, "email", wanted) : false,
  ]);
  return found.includes(true);
}

// Creates an offer for one unpaid order. The 6 hours do not start here: call startOffer when the message is delivered.
// Returns { offerId, link }, or null when this order cannot get an offer. The link cannot be read again later.
// Throws DbError when the database fails. Never log the link.
export async function createOffer(orderId) {
  const order = await findOrder(orderId, "id");
  if (!order || !["started", "failed", "dropped"].includes(order.status)) return null;
  const mode = orderMode(order);
  const phone = normalizePhone(order.phone);
  if (!mode || mode !== serverMode() || !phone) return null;
  if (await hasPaid(mode, phone, [order.email])) return null;

  const token = crypto.randomBytes(32).toString("hex");
  const { data, error } = await getSupabase()
    .from("offers")
    .insert({
      order_id: order.id,
      phone,
      amount_off_paise: AMOUNT_OFF_PAISE,
      code: OFFER_CODE,
      mode,
      token_hash: hashToken(token),
    })
    .select("id")
    .single();
  if (error) throw new DbError("create offer", error);
  return { offerId: data.id, link: offerLink(token) };
}

// Starts the 6 hours. Only the first call changes anything, so the time is never extended.
// Returns the started offer, or null when it was already started, is used, is dead or does not exist.
export async function startOffer(offerId) {
  const now = Date.now();
  const { data, error } = await getSupabase()
    .from("offers")
    .update({ started_at: new Date(now).toISOString(), expires_at: new Date(now + OFFER_MS).toISOString() })
    .eq("id", offerId)
    .is("started_at", null)
    .is("used_at", null)
    .gt("created_at", new Date(now - START_WITHIN_MS).toISOString())
    .select("*")
    .maybeSingle();
  if (error) throw new DbError("start offer", error);
  return data;
}

// Ends an offer whose message was not delivered. One that has started was delivered, so it stays. Never throws.
export async function cancelOffer(offerId) {
  const now = new Date().toISOString();
  const { error } = await getSupabase()
    .from("offers")
    .update({ started_at: now, expires_at: now })
    .eq("id", offerId)
    .is("started_at", null);
  if (error) console.error("offers: could not cancel the offer", { offerId, code: dbCode(error) });
  return !error;
}

async function findOffer(column, value) {
  const { data, error } = await getSupabase().from("offers").select("*").eq(column, value).maybeSingle();
  if (isMissingTable(error)) return null; // migration 008 not run yet: there are no offers
  if (error) throw new DbError("find offer", error);
  return data;
}

// Checks a token from the browser, and starts the offer if the link was opened before the message was marked delivered.
// Returns { offer, price }, or null when the offer cannot be used. Throws DbError when the database fails.
export async function checkOffer(token, { email } = {}) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
  let offer = await findOffer("token_hash", hashToken(token));
  if (!offer || offer.used_at || offer.mode !== serverMode()) return null;
  if (offer.expires_at && Date.parse(offer.expires_at) <= Date.now()) return null;

  const order = await findOrder(offer.order_id, "id");
  if (!order || order.status === "paid" || order.status === "refunded") return null;
  if (await hasPaid(offer.mode, offer.phone, [order.email, email])) return null;

  const price = getPrice() - offer.amount_off_paise;
  if (price <= 0) return null;

  // Read again when the start changed nothing: the delivery webhook may have started it a moment ago.
  if (!offer.started_at) offer = (await startOffer(offer.id)) ?? (await findOffer("id", offer.id));
  if (!offer?.expires_at || offer.used_at || Date.parse(offer.expires_at) <= Date.now()) return null;
  return { offer, price };
}

// Read only. Why a payment for an offer order cannot be accepted: "late", "used", or null when it can.
// What counts is when the buyer paid, not when Razorpay told us.
export async function offerProblem(order, payment) {
  const offer = await findOffer("id", order.offer_id);
  if (offer?.used_order_id === order.id) return null;
  if (offer?.used_at) return "used";
  const paidAt = Number.isFinite(payment.created_at) ? payment.created_at * 1000 : Date.now();
  if (!offer?.expires_at || paidAt > Date.parse(offer.expires_at) + PAY_GRACE_MS) return "late";
  return null;
}

// Marks the offer used by this order. Call it only for a confirmed payment. Safe to repeat for the same order.
// Returns the same values as offerProblem. Two orders paid with one offer at the same time: only one gets null.
export async function useOffer(order, payment) {
  const problem = await offerProblem(order, payment);
  if (problem) return problem;
  const { data, error } = await getSupabase()
    .from("offers")
    .update({ used_at: new Date().toISOString(), used_order_id: order.id })
    .eq("id", order.offer_id)
    .is("used_at", null)
    .select("id")
    .maybeSingle();
  if (error) throw new DbError("mark offer used", error);
  return data ? null : offerProblem(order, payment); // already used: by this order, or by another one
}
