// Vercel Cron, once a day at 20:30 UTC (2:00 AM in India): saves all orders as a CSV in a private Drive folder.
// Refuses to run when that folder is the course folder, is inside it, or is shared with anyone.
import { getSupabase } from "./_lib/supabase.js";
import { getDrive, googleCall, googleError } from "./_lib/google.js";
import { alertOnce } from "./_lib/alerts.js";
import { isAuthorized } from "./_lib/cron-auth.js";
import { dbCode, safeText } from "./_lib/log.js";

const REQUIRED_ENV = [
  "BACKUP_FOLDER_ID",
  "COURSE_FOLDER_ID",
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "GOOGLE_OAUTH_REFRESH_TOKEN",
];
const KEEP_DAYS = 30;
const PAGE_SIZE = 1000;
const MAX_PARENTS = 20;
const GOOGLE_TIMEOUT_MS = 10000;
const UPLOAD_TIMEOUT_MS = 60000;
const DB_TIMEOUT_MS = 30000;

// A file is deleted only when it has both this hidden Drive label and a name made by this job.
const LABEL = { key: "zyvex_backup", value: "orders" };
const FILE_NAME_RE = /^zyvex-orders-backup-\d{4}-\d{2}-\d{2}\.csv$/;
const FOLDER_TYPE = "application/vnd.google-apps.folder";

// The message is written by this file, so it is safe to show in an alert.
class BackupError extends Error {}

function reply(status, body, headers) {
  return Response.json(body, { status, headers });
}

function methodNotAllowed() {
  return reply(405, { error: "Method not allowed." }, { Allow: "GET" });
}

function indiaDate() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

async function checkFolder(folderId) {
  const courseId = process.env.COURSE_FOLDER_ID.trim();
  if (folderId === courseId) throw new BackupError("BACKUP_FOLDER_ID is the course folder");

  const getFile = async (fileId) =>
    (
      await googleCall(GOOGLE_TIMEOUT_MS, (options) =>
        getDrive().files.get(
          { fileId, supportsAllDrives: true, fields: "id,mimeType,trashed,shared,driveId,parents" },
          options
        )
      )
    ).data;

  const folder = await getFile(folderId);
  if (folder.mimeType !== FOLDER_TYPE || folder.trashed) throw new BackupError("BACKUP_FOLDER_ID is not a usable folder");
  if (folder.driveId) throw new BackupError("the backup folder is in a shared drive");

  const permissions = [];
  let pageToken;
  do {
    const { data } = await googleCall(GOOGLE_TIMEOUT_MS, (options) =>
      getDrive().permissions.list(
        { fileId: folderId, supportsAllDrives: true, pageSize: 100, pageToken, fields: "nextPageToken,permissions(id,type,role)" },
        options
      )
    );
    permissions.push(...(data.permissions ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  const onlyOwner = permissions.length === 1 && permissions[0].type === "user" && permissions[0].role === "owner";
  if (folder.shared || !onlyOwner) throw new BackupError("the backup folder is shared");

  // Inside the course folder it would be shared with the next buyer.
  let parentId = folder.parents?.[0];
  for (let i = 0; parentId && i < MAX_PARENTS; i += 1) {
    if (parentId === courseId) throw new BackupError("the backup folder is inside the course folder");
    parentId = (await getFile(parentId)).parents?.[0];
  }
}

async function readAllOrders() {
  const rows = [];
  for (;;) {
    const { data, error } = await getSupabase()
      .from("orders")
      .select("*")
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(rows.length, rows.length + PAGE_SIZE - 1)
      .abortSignal(AbortSignal.timeout(DB_TIMEOUT_MS));
    if (error) {
      console.error("cron-backup: could not read the orders", { code: dbCode(error) });
      throw new BackupError("the orders could not be read from Supabase");
    }
    if (!data.length) return rows;
    rows.push(...data);
  }
}

// A cell starting with one of these can run as a formula in Excel or Google Sheets. A leading ' makes it plain text.
const FORMULA_RE = /^\s*[=+\-@\uff1d\uff0b\uff0d\uff20]|^[\t\r\n]/;

function csvCell(value) {
  if (value === null || value === undefined) return "";
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return `"${(FORMULA_RE.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
}

function toCsv(rows) {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  if (!columns.length) columns.push("id");
  const lines = [columns, ...rows.map((row) => columns.map((column) => row[column]))];
  return `\ufeff${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}\r\n`; // \ufeff: Excel reads it as UTF-8
}

async function saveFile(folderId, csv) {
  const { data } = await googleCall(UPLOAD_TIMEOUT_MS, (options) =>
    getDrive().files.create(
      {
        requestBody: {
          name: `zyvex-orders-backup-${indiaDate()}.csv`,
          mimeType: "text/csv",
          parents: [folderId],
          appProperties: { [LABEL.key]: LABEL.value },
        },
        media: { mimeType: "text/csv", body: csv },
        fields: "id,size",
      },
      options
    )
  );
  if (data.size !== undefined && Number(data.size) !== Buffer.byteLength(csv, "utf8")) {
    throw new BackupError("the saved file is not complete");
  }
}

async function deleteOldFiles(folderId) {
  const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  const old = [];
  let pageToken;
  do {
    const { data } = await googleCall(GOOGLE_TIMEOUT_MS, (options) =>
      getDrive().files.list(
        {
          q:
            `'${folderId.replace(/['\\]/g, "\\$&")}' in parents and trashed = false and ` +
            `appProperties has { key='${LABEL.key}' and value='${LABEL.value}' } and ` +
            `createdTime < '${new Date(cutoff).toISOString()}'`,
          pageSize: 100,
          pageToken,
          fields: "nextPageToken,files(id,name,createdTime,parents,appProperties)",
        },
        options
      )
    );
    old.push(...(data.files ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken);

  let deleted = 0;
  for (const file of old) {
    // Checked again here: nothing is deleted on the search result alone.
    const ours =
      FILE_NAME_RE.test(file.name) &&
      file.appProperties?.[LABEL.key] === LABEL.value &&
      file.parents?.includes(folderId) &&
      Date.parse(file.createdTime) < cutoff;
    if (!ours) continue;
    await googleCall(GOOGLE_TIMEOUT_MS, (options) => getDrive().files.delete({ fileId: file.id }, options));
    deleted += 1;
  }
  return deleted;
}

function reasonFor(err) {
  if (err instanceof BackupError) return err.message;
  const { status, message } = googleError(err);
  if (/invalid_grant/.test(message)) return "the Google login has expired or was revoked";
  if (message === "timed out") return "Google Drive did not answer in time";
  return status ? `Google Drive answered with error ${status}` : "unexpected error, see the Vercel logs";
}

async function alertTeam(kind, problem, steps) {
  await alertOnce(`backup-${kind}:${indiaDate()}`, { problem, subject: `Course alert: order backup ${kind}`, steps });
}

export async function GET(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error("cron-backup: missing environment variable: CRON_SECRET");
    return reply(500, { error: "Cron is not configured." });
  }
  if (!isAuthorized(request.headers.get("authorization"), secret)) {
    return reply(401, { error: "Unauthorized." });
  }

  let folderId;
  let orders;
  try {
    const missing = REQUIRED_ENV.filter((key) => !process.env[key]?.trim());
    if (missing.length) throw new BackupError(`missing in Vercel: ${missing.join(", ")}`);
    folderId = process.env.BACKUP_FOLDER_ID.trim();
    await checkFolder(folderId);
    const rows = await readAllOrders();
    await saveFile(folderId, toCsv(rows));
    orders = rows.length;
  } catch (err) {
    console.error("cron-backup: failed", { error: safeText(googleError(err).message) });
    await alertTeam("failed", `The daily order backup failed: ${reasonFor(err)}.`, [
      "Fix the problem above. The next backup runs at 2:00 AM.",
      "Until then, export the orders table from Supabase by hand if you need a copy.",
    ]);
    return reply(500, { error: "Backup failed." });
  }

  // Old files go only after today's backup is safely saved.
  let deleted = 0;
  try {
    deleted = await deleteOldFiles(folderId);
  } catch (err) {
    console.error("cron-backup: could not delete old backups", { error: safeText(googleError(err).message) });
    await alertTeam("cleanup failed", `Today's order backup is saved, but old backups could not be deleted: ${reasonFor(err)}.`, [
      `Delete backup files older than ${KEEP_DAYS} days by hand if this keeps happening.`,
    ]);
  }
  console.log("cron-backup: done", { orders, deleted });
  return reply(200, { orders, deleted });
}

export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
