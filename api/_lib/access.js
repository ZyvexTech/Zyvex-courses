// Course delivery: share the Drive folder with the buyer (Viewer only) and send the access email.
import crypto from "node:crypto";
import { getDrive, getGmail } from "./google.js";
import { getSupabase } from "./supabase.js";
import { accessAlertEmail, accessEmail, notGoogleEmail } from "./email-templates.js";

const REQUIRED_ENV = [
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "GOOGLE_OAUTH_REFRESH_TOKEN",
  "COURSE_FOLDER_ID",
  "MAIL_FROM",
  "SUPPORT_WHATSAPP",
];

// Team alerts go here when ALERT_EMAIL is not set. Also the account the emails are sent from.
const TEAM_EMAIL = "course@zyvextech.co";
const ALERT_TIMEOUT_MS = 5000;

// The only role this code ever grants.
const ROLE = "reader";

function folderUrl(folderId) {
  return `https://drive.google.com/drive/folders/${folderId}`;
}

// Pulls status, reasons and message out of a googleapis (gaxios) error.
function googleError(err) {
  const apiError = err?.response?.data?.error;
  const list = Array.isArray(apiError?.errors) ? apiError.errors : Array.isArray(err?.errors) ? err.errors : [];
  return {
    status: err?.response?.status ?? (typeof err?.code === "number" ? err.code : undefined),
    reasons: list.map((e) => e?.reason).filter(Boolean),
    message: String(apiError?.message ?? list[0]?.message ?? err?.message ?? "unknown error"),
  };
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

function shortMessage(message) {
  return String(message).replace(/\s+/g, " ").trim().slice(0, 200);
}

// Row updates never throw: a failed write is logged and reported as false.
async function updateRow(id, fields, step) {
  const { error } = await getSupabase().from("orders").update(fields).eq("id", id);
  if (error) {
    console.error(`access: could not save ${step}`, { rowId: id, error: error.message });
    return false;
  }
  return true;
}

function headerSafe(value) {
  return String(value).replace(/[\r\n]+/g, " ").trim();
}

// Non-ASCII text is split into encoded words of at most 75 characters, the limit for mail headers.
function encodeHeader(value) {
  if (/^[\x20-\x7e]*$/.test(value) && !value.includes("=?")) return value;
  const chunks = [""];
  for (const char of value) {
    if (Buffer.byteLength(chunks.at(-1) + char, "utf8") > 45) chunks.push("");
    chunks[chunks.length - 1] += char;
  }
  return chunks.map((chunk) => `=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`).join("\r\n ");
}

function base64Body(content) {
  return Buffer.from(content.replace(/\r?\n/g, "\r\n"), "utf8")
    .toString("base64")
    .replace(/.{76}/g, "$&\r\n");
}

// RFC 2822 message, multipart/alternative (plain text + HTML), UTF-8, base64url for Gmail.
function buildRawMessage({ from, to, subject, text, html }) {
  const boundary = `zyvex_${crypto.randomUUID()}`;
  const message = [
    `From: ${headerSafe(from)}`,
    `To: ${headerSafe(to)}`,
    `Subject: ${encodeHeader(headerSafe(subject))}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Body(text),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Body(html),
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return Buffer.from(message, "utf8").toString("base64url");
}

async function sendEmail(to, content) {
  const raw = buildRawMessage({ from: process.env.MAIL_FROM, to, ...content });
  await getGmail().users.messages.send({ userId: "me", requestBody: { raw } });
}

export async function grantAccess(order) {
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length) {
    console.error(`access: missing environment variables: ${missing.join(", ")}`, { rowId: order.id });
    await updateRow(order.id, { access_error: "not_configured" }, "access_error");
    return { granted: false };
  }

  const folderId = process.env.COURSE_FOLDER_ID;
  const supportWhatsapp = process.env.SUPPORT_WHATSAPP;

  // a) Share the folder as Viewer, without Google's own notification email.
  let permissionId;
  try {
    const { data } = await getDrive().permissions.create({
      fileId: folderId,
      sendNotificationEmail: false,
      supportsAllDrives: true,
      fields: "id",
      requestBody: { type: "user", role: ROLE, emailAddress: order.email },
    });
    permissionId = data.id;
  } catch (err) {
    const info = googleError(err);

    // b) The address has no Google account.
    if (isNoGoogleAccount(info)) {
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
        console.error("access: could not save access_error", { rowId: order.id, error: error.message });
      } else if (claimed) {
        try {
          await sendEmail(order.email, notGoogleEmail({ name: order.name, email: order.email, supportWhatsapp }));
          console.log("access: sent not-a-Google-account email", { rowId: order.id });
        } catch (mailErr) {
          console.error("access: could not send not-a-Google-account email", {
            rowId: order.id,
            error: shortMessage(googleError(mailErr).message),
          });
        }
      }
      return { granted: false };
    }

    // c) Any other Drive error.
    const message = shortMessage(`drive ${info.status ?? ""} ${info.reasons.join(",")}: ${info.message}`);
    console.error("access: Drive share failed", { rowId: order.id, error: message });
    await updateRow(order.id, { access_error: message }, "access_error");
    return { granted: false };
  }

  // d) Shared. Record it, then send the access email.
  await updateRow(order.id, { drive_permission_id: permissionId, access_error: null }, "drive_permission_id");
  console.log("access: folder shared", { rowId: order.id, permissionId });

  // Claim the email first so two events arriving together cannot both send it.
  const { data: claimed, error: claimError } = await getSupabase()
    .from("orders")
    .update({ access_email_sent_at: new Date().toISOString() })
    .eq("id", order.id)
    .is("access_email_sent_at", null)
    .select("id")
    .maybeSingle();
  if (claimError) {
    console.error("access: could not claim access email", { rowId: order.id, error: claimError.message });
    await updateRow(order.id, { access_error: "email_failed" }, "access_error");
    return { granted: true };
  }
  if (!claimed) {
    return { granted: true }; // already sent
  }

  try {
    await sendEmail(
      order.email,
      accessEmail({ name: order.name, email: order.email, folderUrl: folderUrl(folderId), supportWhatsapp })
    );
    console.log("access: access email sent", { rowId: order.id });
  } catch (mailErr) {
    console.error("access: access email failed", {
      rowId: order.id,
      error: shortMessage(googleError(mailErr).message),
    });
    await updateRow(order.id, { access_email_sent_at: null, access_error: "email_failed" }, "email_failed");
  }
  return { granted: true };
}

// True for a saved access_error that can go away by itself: Google 5xx, rate limits and network errors.
// Reads the "drive <status> <reasons>: <message>" text written by grantAccess.
export function isTemporaryAccessError(accessError) {
  const match = /^drive (?:(\d{3}) )?([^:]*):(.*)$/.exec(accessError ?? "");
  if (!match) return false;
  const [, status, reasons, message] = match;
  if (status) return /^(?:408|429|5\d\d)$/.test(status) || /(?:rate|daily)LimitExceeded/i.test(reasons);
  return /E(?:TIMEDOUT|CONNRESET|CONNREFUSED|CONNABORTED|NOTFOUND|AI_AGAIN|PIPE|HOSTUNREACH|NETUNREACH)|time(?:d )?-?out|socket|network|fetch failed|premature close|aborted/i.test(message);
}

// Tells the team that a paid order has no course access. Never throws.
// Sent once per order; again: true sends a new one after a manual fix that failed too.
export async function sendAccessAlert(order, { again = false } = {}) {
  let timer;
  try {
    // Read the row again: it has the reason, and access may have been granted in the meantime.
    const { data, error } = await getSupabase().from("orders").select("*").eq("id", order.id).maybeSingle();
    if (error) console.error("access: could not read the order for the alert", { rowId: order.id, error: error.message });
    const row = data ?? order;
    if (row.access_granted_at || (row.access_alert_sent_at && !again)) return;

    const to = process.env.ALERT_EMAIL || TEAM_EMAIL;
    const from = process.env.MAIL_FROM || TEAM_EMAIL; // MAIL_FROM itself may be what is missing
    await Promise.race([
      sendEmail(to, { from, ...accessAlertEmail(row) }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), ALERT_TIMEOUT_MS);
      }),
    ]);
    console.log("access: team alert sent", { rowId: order.id });
    await updateRow(order.id, { access_alert_sent_at: new Date().toISOString() }, "access_alert_sent_at");
  } catch (err) {
    console.error("access: team alert failed", { rowId: order.id, error: shortMessage(googleError(err).message) });
  } finally {
    clearTimeout(timer);
  }
}

// Removes the buyer's Viewer access. Not wired to anything yet.
export async function revokeAccess(order) {
  if (!order.drive_permission_id) {
    console.error("access: no drive_permission_id to revoke", { rowId: order.id });
    return { revoked: false };
  }
  try {
    await getDrive().permissions.delete({
      fileId: process.env.COURSE_FOLDER_ID,
      permissionId: order.drive_permission_id,
      supportsAllDrives: true,
    });
    console.log("access: access revoked", { rowId: order.id });
    return { revoked: true };
  } catch (err) {
    console.error("access: revoke failed", { rowId: order.id, error: shortMessage(googleError(err).message) });
    return { revoked: false };
  }
}
