// Vercel Cron: marks checkouts that never finished as 'dropped' and queues a reminder.
// Then retries course access for paid orders that did not get it.
// Web-standard handler (named GET export), the same style as api/razorpay-webhook.js.
import crypto from "node:crypto";
import { getSupabase } from "../lib/supabase.js";
import { sendDroppedReminder } from "../lib/reminders.js";
import { grantAccess, isTemporaryAccessError, sendAccessAlert } from "../lib/access.js";

const DROP_AFTER_MINUTES = 30;
const MAX_ROWS = 500;
const UPDATE_BATCH = 100; // keeps the id list in each update request short

const ACCESS_WAIT_MINUTES = 10; // leaves time for the webhook, or for someone editing the row
const ACCESS_RETRY_DAYS = 3;
const MAX_ACCESS_RETRIES = 5;

function reply(status, body, headers) {
  return Response.json(body, { status, headers });
}

function methodNotAllowed() {
  return reply(405, { error: "Method not allowed." }, { Allow: "GET" });
}

function isAuthorized(header, secret) {
  if (!header) return false;
  const a = Buffer.from(header, "utf8");
  const b = Buffer.from(`Bearer ${secret}`, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Paid orders to retry. access_error NULL (never tried, or fixed by hand) comes first, then temporary
// errors. Everything else, such as no_google_account, waits for someone to set access_error to NULL.
async function findAccessRetries(supabase) {
  const waiting = () =>
    supabase
      .from("orders")
      .select("*")
      .eq("status", "paid")
      .is("access_granted_at", null)
      .lt("updated_at", new Date(Date.now() - ACCESS_WAIT_MINUTES * 60 * 1000).toISOString());

  const { data: untried, error: untriedError } = await waiting()
    .is("access_error", null)
    .order("updated_at", { ascending: true })
    .limit(MAX_ACCESS_RETRIES);
  if (untriedError) throw untriedError;

  // The payment time is not stored. created_at is always before it, so this never goes past 3 days.
  const { data: failed, error: failedError } = await waiting()
    .like("access_error", "drive %")
    .gt("created_at", new Date(Date.now() - ACCESS_RETRY_DAYS * 24 * 60 * 60 * 1000).toISOString())
    .order("updated_at", { ascending: true })
    .limit(MAX_ROWS);
  if (failedError) throw failedError;

  const temporary = failed.filter((row) => isTemporaryAccessError(row.access_error));
  return [...untried, ...temporary].slice(0, MAX_ACCESS_RETRIES);
}

// Never throws: a problem here must not affect the dropped-order work or its response.
async function retryAccess(supabase) {
  let tried = 0;
  let granted = 0;
  try {
    for (const row of await findAccessRetries(supabase)) {
      tried += 1;
      try {
        const result = await grantAccess(row); // clears access_error when it succeeds
        if (result?.granted === true) {
          granted += 1;
          const { error } = await supabase
            .from("orders")
            .update({ access_granted_at: new Date().toISOString() })
            .eq("id", row.id);
          if (error) {
            console.error("cron-dropped: could not save access_granted_at", { rowId: row.id, error: error.message });
          }
          continue;
        }
      } catch (err) {
        const message = err?.message ?? String(err);
        console.error("cron-dropped: grantAccess failed", { rowId: row.id, error: message });
        // Save a reason, or this row would be tried and alerted again on every run.
        await supabase.from("orders").update({ access_error: `unexpected: ${message}`.slice(0, 200) }).eq("id", row.id);
      }
      // A failed manual fix gets a new alert. A temporary error only if its first alert was never sent.
      if (row.access_error === null) await sendAccessAlert(row, { again: true });
      else if (row.access_alert_sent_at === null) await sendAccessAlert(row);
    }
  } catch (err) {
    console.error("cron-dropped: access retry failed", { tried, granted, error: err?.message ?? String(err) });
    return;
  }
  if (tried) console.log("cron-dropped: access retried", { tried, granted });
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

  let checked = 0;
  let dropped = 0;
  let reminded = 0;

  try {
    const supabase = getSupabase();
    const cutoff = new Date(Date.now() - DROP_AFTER_MINUTES * 60 * 1000).toISOString();

    const { data: candidates, error: findError } = await supabase
      .from("orders")
      .select("id")
      .eq("status", "started")
      .lt("created_at", cutoff)
      .order("created_at", { ascending: true })
      .limit(MAX_ROWS);
    if (findError) throw findError;
    checked = candidates.length;

    // Only rows still 'started' change, so a row paid in the meantime is never touched.
    const changed = [];
    const ids = candidates.map((row) => row.id);
    for (let i = 0; i < ids.length; i += UPDATE_BATCH) {
      const { data, error } = await supabase
        .from("orders")
        .update({ status: "dropped" })
        .in("id", ids.slice(i, i + UPDATE_BATCH))
        .eq("status", "started")
        .select("*");
      if (error) throw error;
      changed.push(...data);
    }
    dropped = changed.length;

    for (const row of changed) {
      if (row.whatsapp_consent !== true || row.reminder_sent_at) continue;
      try {
        const result = await sendDroppedReminder(row);
        if (result?.sent === true) {
          const { error } = await supabase
            .from("orders")
            .update({ reminder_sent_at: new Date().toISOString() })
            .eq("id", row.id);
          if (error) {
            console.error("cron-dropped: could not save reminder_sent_at", { rowId: row.id, error: error.message });
          }
          reminded += 1;
        }
      } catch (err) {
        console.error("cron-dropped: reminder failed", { rowId: row.id, error: err?.message ?? String(err) });
      }
    }
  } catch (err) {
    console.error("cron-dropped: database error", {
      checked,
      dropped,
      error: err?.message ?? String(err),
    });
    return reply(500, { error: "Temporary error." });
  }

  console.log("cron-dropped: done", { checked, dropped, reminded });

  await retryAccess(getSupabase());
  return reply(200, { checked, dropped, reminded });
}

export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
