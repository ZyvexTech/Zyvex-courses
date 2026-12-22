// Vercel Cron: marks checkouts that never finished as 'dropped' and queues a reminder.
// Web-standard handler (named GET export), the same style as api/razorpay-webhook.js.
import crypto from "node:crypto";
import { getSupabase } from "../lib/supabase.js";
import { sendDroppedReminder } from "../lib/reminders.js";

const DROP_AFTER_MINUTES = 30;
const MAX_ROWS = 500;
const UPDATE_BATCH = 100; // keeps the id list in each update request short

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
  return reply(200, { checked, dropped, reminded });
}

export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
