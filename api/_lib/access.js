// Course delivery: share the Drive folder with the buyer (Viewer only) and send the access email.
import { getDrive, googleCall, googleError } from "./google.js";
import { getSupabase } from "./supabase.js";
import { sendEmail } from "./mail.js";
import { accessEmail, notGoogleEmail } from "./email-templates.js";
import { sendTeamAlert } from "./alerts.js";
import { otherPaidOrder, updateRow } from "./orders.js";
import { modeMatches } from "./mode.js";
import { dbCode, safeText } from "./log.js";

const REQUIRED_ENV = [
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "GOOGLE_OAUTH_REFRESH_TOKEN",
  "COURSE_FOLDER_ID",
  "MAIL_FROM",
  "SUPPORT_WHATSAPP",
];

const GOOGLE_TIMEOUT_MS = 10000;

// The only role this code ever grants or removes.
const ROLE = "reader";

// Values of access_error while the folder is shared but the access email is not confirmed as sent.
export const EMAIL_PENDING = ["email_sending", "email_failed"];
// "email_sending" older than this means the function was stopped before the email finished.
const EMAIL_CLAIM_MINUTES = 10;
// Value of access_error after a refund removed the buyer's access.
const ACCESS_REMOVED = "access_removed";

function folderUrl(folderId) {
  return `https://drive.google.com/drive/folders/${folderId}`;
}

// Drive refuses to share with an address that has no Google account when
// sendNotificationEmail is false: 400, reason "invalidSharingRequest",
// message "... there is no Google account associated with this email address ...".
function isNoGoogleAccount(info) {
  return (
    info.status === 400 &&
    info.reasons.includes("invalidSharingRequest") &&
    /no google account/i.test(info.message)
  );
}

// Returns { granted, emailed }.
// granted: the folder is shared. emailed: true sent, false failed, undefined another run is sending it now.
export async function grantAccess(order) {
  if (order.status === "refunded") return { granted: false };
  if (!modeMatches(order)) {
    console.error("access: the order's mode does not match the Razorpay key, no access given", { rowId: order.id });
    return { granted: false };
  }

  // Shared earlier, only the email is missing. A row corrected by hand has access_error NULL and is shared again.
  const emailOnly = Boolean(order.drive_permission_id) && EMAIL_PENDING.includes(order.access_error);

  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length) {
    console.error(`access: missing environment variables: ${missing.join(", ")}`, { rowId: order.id });
    await updateRow(order.id, { access_error: emailOnly ? "email_failed" : "not_configured" }, "access_error");
    return { granted: emailOnly, emailed: false };
  }

  if (!emailOnly) {
    const shared = await shareFolder(order);
    if (!shared) return { granted: false };
  }
  return sendAccessEmail(order);
}

async function shareFolder(order) {
  // a) Share the folder as Viewer, without Google's own notification email.
  let permissionId;
  try {
    const { data } = await googleCall(GOOGLE_TIMEOUT_MS, (options) =>
      getDrive().permissions.create(
        {
          fileId: process.env.COURSE_FOLDER_ID,
          sendNotificationEmail: false,
          supportsAllDrives: true,
          fields: "id",
          requestBody: { type: "user", role: ROLE, emailAddress: order.email },
        },
        options
      )
    );
    permissionId = data.id;
  } catch (err) {
    const info = googleError(err);

    // b) The address has no Google account.
    if (isNoGoogleAccount(info)) {
      await handleNoGoogleAccount(order);
      return false;
    }

    // c) Any other Drive error.
    const message = safeText(`drive ${info.status ?? ""} ${info.reasons.join(",")}: ${info.message}`);
    console.error("access: Drive share failed", { rowId: order.id, error: message });
    await updateRow(order.id, { access_error: message }, "access_error");
    return false;
  }

  // d) Shared. Record it, unless the order was refunded in the meantime: then take the access back.
  const { data: saved, error } = await getSupabase()
    .from("orders")
    .update({ drive_permission_id: permissionId })
    .eq("id", order.id)
    .neq("status", "refunded")
    .select("id")
    .maybeSingle();
  if (error) {
    console.error("access: could not save drive_permission_id", { rowId: order.id, code: dbCode(error) });
  } else if (!saved) {
    console.error("access: order was refunded while the folder was being shared", { rowId: order.id });
    await removeFolderAccess({ ...order, drive_permission_id: permissionId });
    return false;
  }
  console.log("access: folder shared", { rowId: order.id });
  return true;
}

async function handleNoGoogleAccount(order) {
  console.error("access: buyer email is not a Google account", { rowId: order.id });
  // Only the first time this row gets the error sends the email, so a second
  // webhook event for the same payment does not email the buyer twice.
  const { data: claimed, error } = await getSupabase()
    .from("orders")
    .update({ access_error: "no_google_account" })
    .eq("id", order.id)
    .or("access_error.is.null,access_error.neq.no_google_account")
    .select("id")
    .maybeSingle();
  if (error) {
    console.error("access: could not save access_error", { rowId: order.id, code: dbCode(error) });
    return;
  }
  if (!claimed) return;
  try {
    await sendEmail({
      from: process.env.MAIL_FROM,
      to: order.email,
      ...notGoogleEmail({ name: order.name, email: order.email, supportWhatsapp: process.env.SUPPORT_WHATSAPP }),
      timeoutMs: GOOGLE_TIMEOUT_MS,
    });
    console.log("access: sent not-a-Google-account email", { rowId: order.id });
  } catch (err) {
    console.error("access: could not send not-a-Google-account email", {
      rowId: order.id,
      error: safeText(googleError(err).message),
    });
  }
}

// access_email_sent_at is written only after Gmail accepted the email. While it is being sent, access_error is
// "email_sending", so two events arriving together cannot both send it.
async function sendAccessEmail(order) {
  const staleBefore = new Date(Date.now() - EMAIL_CLAIM_MINUTES * 60 * 1000).toISOString();
  const { data: claimed, error: claimError } = await getSupabase()
    .from("orders")
    .update({ access_error: "email_sending" })
    .eq("id", order.id)
    .neq("status", "refunded")
    .is("access_email_sent_at", null)
    .or(`access_error.is.null,access_error.neq.email_sending,updated_at.lt."${staleBefore}"`)
    .select("id")
    .maybeSingle();
  if (claimError) {
    console.error("access: could not claim access email", { rowId: order.id, code: dbCode(claimError) });
    await updateRow(order.id, { access_error: "email_failed" }, "access_error");
    return { granted: true, emailed: false };
  }

  if (!claimed) {
    const { data: row } = await getSupabase().from("orders").select("*").eq("id", order.id).maybeSingle();
    if (row?.status === "refunded") return { granted: false };
    if (!row?.access_email_sent_at) return { granted: true, emailed: undefined };
    if (row.access_error) await updateRow(order.id, { access_error: null }, "access_error");
    return { granted: true, emailed: true };
  }

  try {
    await sendEmail({
      from: process.env.MAIL_FROM,
      to: order.email,
      ...accessEmail({
        name: order.name,
        email: order.email,
        folderUrl: folderUrl(process.env.COURSE_FOLDER_ID),
        supportWhatsapp: process.env.SUPPORT_WHATSAPP,
      }),
      timeoutMs: GOOGLE_TIMEOUT_MS,
    });
  } catch (err) {
    console.error("access: access email failed", { rowId: order.id, error: safeText(googleError(err).message) });
    await updateRow(order.id, { access_error: "email_failed" }, "email_failed");
    return { granted: true, emailed: false };
  }

  console.log("access: access email sent", { rowId: order.id });
  const sent = { access_email_sent_at: new Date().toISOString(), access_error: null };
  // Tried twice: without this record the cron would send the email again.
  if (!(await updateRow(order.id, sent, "access_email_sent_at"))) {
    await updateRow(order.id, sent, "access_email_sent_at");
  }
  return { granted: true, emailed: true };
}

// True for a saved access_error that can go away by itself: Google 5xx, rate limits and network errors.
// Reads the "drive <status> <reasons>: <message>" text written by shareFolder.
export function isTemporaryAccessError(accessError) {
  const match = /^drive (?:(\d{3}) )?([^:]*):(.*)$/.exec(accessError ?? "");
  if (!match) return false;
  const [, status, reasons, message] = match;
  if (status) return /^(?:408|429|5\d\d)$/.test(status) || /(?:rate|daily)LimitExceeded/i.test(reasons);
  return /E(?:TIMEDOUT|CONNRESET|CONNREFUSED|CONNABORTED|NOTFOUND|AI_AGAIN|PIPE|HOSTUNREACH|NETUNREACH)|time(?:d )?-?out|socket|network|fetch failed|premature close|aborted/i.test(message);
}

// True for errors that go away once the team fixes the Google login or the settings in Vercel.
export function isSetupAccessError(accessError) {
  return accessError === "not_configured" || /^drive .*invalid_grant/.test(accessError ?? "");
}

const WRONG_EMAIL_STEPS = [
  "Ask the buyer on WhatsApp for their correct Gmail or Google account email.",
  "In Supabase, open the orders table, correct the email in this row and set access_error to NULL.",
  "Access is retried automatically, normally within 30 minutes.",
];

// Telegram text, first line of the email and steps for each reason.
function describeAccessProblem(accessError) {
  const intro = "This buyer has paid but did not get course access.";
  if (EMAIL_PENDING.includes(accessError)) {
    return {
      problem: "The course folder is shared, but the access email was not sent.",
      steps: [
        "The email is sent again automatically, normally within 30 minutes, for up to 14 days.",
        "If the buyer contacts you first, send them the course folder link yourself.",
      ],
    };
  }
  if (accessError === "not_configured") {
    return {
      problem: "Paid but no course access: a Google or course setting is missing in Vercel.",
      intro,
      steps: [
        "Find the missing names in the Vercel logs, add them in Vercel and redeploy.",
        "Access is then retried automatically for up to 14 days after the order.",
      ],
    };
  }
  if (isSetupAccessError(accessError)) {
    return {
      problem: "Paid but no course access: the Google login has expired or was revoked. Every new buyer is affected.",
      intro,
      steps: [
        "Create a new Google refresh token, save it in Vercel as GOOGLE_OAUTH_REFRESH_TOKEN and redeploy.",
        "Access is then retried automatically for up to 14 days after the order.",
      ],
    };
  }
  if (accessError === "no_google_account") {
    return { problem: "Paid but no course access: the buyer's email is not a Google account.", intro, steps: WRONG_EMAIL_STEPS };
  }
  if (accessError?.startsWith("drive ")) {
    return { problem: "Paid but no course access: Google Drive could not share the folder.", intro, steps: WRONG_EMAIL_STEPS };
  }
  return { problem: "Paid but no course access. See the Vercel logs.", intro, steps: WRONG_EMAIL_STEPS };
}

// Tells the team that a paid order has no course access, or that its access email failed. Never throws.
// Sent once per order; again: true sends a new one after a manual fix that failed too.
export async function sendAccessAlert(order, { again = false } = {}) {
  try {
    // Read the row again: it has the reason, and access may have been granted in the meantime.
    const { data, error } = await getSupabase().from("orders").select("*").eq("id", order.id).maybeSingle();
    if (error) console.error("access: could not read the order for the alert", { rowId: order.id, code: dbCode(error) });
    const row = data ?? order;
    if (row.status === "refunded") return;
    if (row.access_granted_at && row.access_error !== "email_failed") return;
    if (row.access_alert_sent_at && !again) return;

    const sent = await sendTeamAlert({
      ...describeAccessProblem(row.access_error),
      subject: `Paid but no access: ${row.name}`,
      order: row,
      orderId: row.razorpay_order_id,
      paymentId: row.razorpay_payment_id,
      details: [["Reason", row.access_error || "unknown (see the Vercel logs)"]],
    });
    if (sent) await updateRow(order.id, { access_alert_sent_at: new Date().toISOString() }, "access_alert_sent_at");
  } catch (err) {
    console.error("access: team alert failed", { rowId: order.id, error: safeText(err?.message) });
  }
}

async function findPermissionId(email) {
  const wanted = String(email).toLowerCase();
  let pageToken;
  do {
    const { data } = await googleCall(GOOGLE_TIMEOUT_MS, (options) =>
      getDrive().permissions.list(
        {
          fileId: process.env.COURSE_FOLDER_ID,
          supportsAllDrives: true,
          pageSize: 100,
          pageToken,
          fields: "nextPageToken,permissions(id,emailAddress)",
        },
        options
      )
    );
    const match = data.permissions?.find((p) => p.emailAddress?.toLowerCase() === wanted);
    if (match) return match.id;
    pageToken = data.nextPageToken;
  } while (pageToken);
  return null;
}

// Removes the buyer's Viewer access after a refund. Returns "removed", "kept" (another paid order uses the
// same account), "none" (nothing was shared) or "failed". Throws DbError when the other orders cannot be read.
export async function removeFolderAccess(order) {
  if (order.access_error === ACCESS_REMOVED) return "removed";
  if (
    (await otherPaidOrder(order)) ||
    // The same Google account written differently, such as with and without dots, has the same permission.
    (order.drive_permission_id && (await otherPaidOrder(order, "drive_permission_id")))
  ) {
    console.log("access: kept, another paid order uses the same account", { rowId: order.id });
    return "kept";
  }
  if (!order.drive_permission_id && order.access_error === "no_google_account") return "none";

  const target = { fileId: process.env.COURSE_FOLDER_ID, supportsAllDrives: true };
  try {
    // No saved ID can still mean shared: the answer from Google, or the save, may have been lost.
    const permissionId = order.drive_permission_id ?? (await findPermissionId(order.email));
    if (!permissionId) return "none";
    try {
      const { data } = await googleCall(GOOGLE_TIMEOUT_MS, (options) =>
        getDrive().permissions.get({ ...target, permissionId, fields: "id,role" }, options)
      );
      if (data.role !== ROLE) {
        console.error("access: not removed, this person is more than a Viewer", { rowId: order.id });
        return "failed";
      }
      await googleCall(GOOGLE_TIMEOUT_MS, (options) =>
        getDrive().permissions.delete({ ...target, permissionId }, options)
      );
    } catch (err) {
      const info = googleError(err);
      const alreadyGone = info.status === 404 && /permission/i.test(info.message); // "File not found" is the folder
      if (!alreadyGone) throw err;
    }
  } catch (err) {
    console.error("access: could not remove access", { rowId: order.id, error: safeText(googleError(err).message) });
    return "failed";
  }
  await updateRow(order.id, { drive_permission_id: null, access_error: ACCESS_REMOVED }, "removed access");
  console.log("access: access removed", { rowId: order.id });
  return "removed";
}
