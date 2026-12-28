// Team alerts: every alert goes out by email and by Telegram. One failing never stops the other.
// Telegram gets only the problem, order ID, payment ID and time. Never put buyer details in "problem".
import { getSupabase } from "./supabase.js";
import { sendEmail } from "./mail.js";
import { teamAlertEmail } from "./email-templates.js";
import { googleError } from "./google.js";
import { dbCode, safeText } from "./log.js";

// Alerts go here when ALERT_EMAIL is not set. Also the account the emails are sent from.
const TEAM_EMAIL = "course@zyvextech.co";
const ALERT_TIMEOUT_MS = 5000;
const CLAIM_TIMEOUT_MS = 3000;

function indiaTime() {
  return `${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })} IST`;
}

// Email only. Never throws. True when Gmail accepted it. Everyone else should use sendTeamAlert or alertOnce.
export async function emailTeam(alert, log) {
  try {
    await sendEmail({
      from: process.env.MAIL_FROM || TEAM_EMAIL, // MAIL_FROM itself may be what is missing
      to: process.env.ALERT_EMAIL || TEAM_EMAIL,
      ...teamAlertEmail(alert),
      timeoutMs: ALERT_TIMEOUT_MS,
    });
    return true;
  } catch (err) {
    console.error("alerts: email failed", { ...log, error: safeText(googleError(err).message) });
    return false;
  }
}

async function telegramTeam({ problem, orderId, paymentId }, log) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) return false;
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: [
          "Zyvex course alert",
          `Problem: ${problem}`,
          `Order ID: ${orderId || "none"}`,
          `Payment ID: ${paymentId || "none"}`,
          `Time: ${indiaTime()}`,
        ].join("\n"),
      }),
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    });
    if (response.ok) return true;
    console.error("alerts: Telegram refused the message", { ...log, status: response.status });
  } catch (err) {
    // The address contains the bot token, and an error message can repeat the address.
    console.error("alerts: Telegram failed", { ...log, error: err?.name });
  }
  return false;
}

// alert: { problem, subject, orderId, paymentId, order, details, steps }. See teamAlertEmail for the last three.
// Never throws. True when at least one channel accepted the alert.
export async function sendTeamAlert(alert) {
  const log = { orderId: alert.orderId, paymentId: alert.paymentId };
  const results = await Promise.all([emailTeam(alert, log), telegramTeam(alert, log)]);
  const sent = results.includes(true);
  if (sent) console.log("alerts: team alert sent", log);
  return sent;
}

// Fallback while the team_alerts table does not exist (migration 006) or cannot be reached.
const sentHere = new Map(); // key: when it was sent

async function claim(key, againAfterMs) {
  if (Date.now() - sentHere.get(key) < againAfterMs) return false;
  sentHere.set(key, Date.now());
  try {
    if (againAfterMs !== Infinity) {
      await getSupabase()
        .from("team_alerts")
        .delete()
        .eq("alert_key", key)
        .lt("created_at", new Date(Date.now() - againAfterMs).toISOString())
        .abortSignal(AbortSignal.timeout(CLAIM_TIMEOUT_MS));
    }
    const { error } = await getSupabase()
      .from("team_alerts")
      .insert({ alert_key: key })
      .abortSignal(AbortSignal.timeout(CLAIM_TIMEOUT_MS));
    if (error?.code === "23505") return false; // already there: sent before
    if (error) console.error("alerts: could not record the alert, sending it anyway", { key, code: dbCode(error) });
  } catch {
    console.error("alerts: could not record the alert, sending it anyway", { key });
  }
  return true;
}

async function release(key) {
  sentHere.delete(key);
  try {
    await getSupabase().from("team_alerts").delete().eq("alert_key", key).abortSignal(AbortSignal.timeout(CLAIM_TIMEOUT_MS));
  } catch { /* the alert is then not repeated */ }
}

// Sends an alert once per key. Never throws. Returns false only when no channel worked,
// and then the next event for the same problem tries again.
// againAfterMs: the same key may be sent again after this time.
export async function alertOnce(key, alert, { againAfterMs = Infinity } = {}) {
  if (!(await claim(key, againAfterMs))) return true;
  const sent = await sendTeamAlert(alert);
  if (!sent) await release(key);
  return sent;
}
