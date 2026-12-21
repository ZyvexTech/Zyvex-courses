// Service account with domain-wide delegation, impersonating a Workspace admin.
import { google } from "googleapis";
import { requireEnv } from "./env.js";

const DIRECTORY_SCOPE = "https://www.googleapis.com/auth/admin.directory.group.member";
const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.send";

function getServiceAccount() {
  const json = Buffer.from(requireEnv("GOOGLE_SERVICE_ACCOUNT_JSON"), "base64").toString("utf8");
  return JSON.parse(json);
}

function getAuth(scopes) {
  const sa = getServiceAccount();
  return new google.auth.JWT({
    email: sa.client_email,
    key: sa.private_key,
    scopes,
    subject: requireEnv("GOOGLE_ADMIN_IMPERSONATE_EMAIL"),
  });
}

export function getDirectoryClient() {
  return google.admin({ version: "directory_v1", auth: getAuth([DIRECTORY_SCOPE]) });
}

export function getGmailClient() {
  return google.gmail({ version: "v1", auth: getAuth([GMAIL_SCOPE]) });
}
