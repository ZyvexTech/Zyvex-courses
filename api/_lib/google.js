// Google APIs as course@zyvextech.co, using a one-time OAuth refresh token.
import { google } from "googleapis";
import { requireEnv } from "./env.js";

const REDIRECT_URI = "https://developers.google.com/oauthplayground";
const LOGIN_TIMEOUT_MS = 10000;

let auth;

function getAuth() {
  if (!auth) {
    auth = new google.auth.OAuth2({
      clientId: requireEnv("GOOGLE_OAUTH_CLIENT_ID"),
      clientSecret: requireEnv("GOOGLE_OAUTH_CLIENT_SECRET"),
      redirectUri: REDIRECT_URI,
      transporterOptions: { timeout: LOGIN_TIMEOUT_MS }, // googleCall cannot stop the login request itself
    });
    auth.setCredentials({ refresh_token: requireEnv("GOOGLE_OAUTH_REFRESH_TOKEN") });
  }
  return auth;
}

export function getDrive() {
  return google.drive({ version: "v3", auth: getAuth() });
}

export function getGmail() {
  return google.gmail({ version: "v1", auth: getAuth() });
}

// Every Google call goes through here: googleCall(ms, (options) => getDrive().files.get({...}, options)).
// The limit covers the login too. The request is also cancelled, so a slow email is not sent after
// it was already reported as failed.
export async function googleCall(ms, call) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      call({ signal: controller.signal, timeout: ms + 1000 }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("timed out"));
          controller.abort();
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Pulls status, reasons and message out of a googleapis (gaxios) error.
// A failed login has a plain text error, such as "invalid_grant".
export function googleError(err) {
  const apiError = err?.response?.data?.error;
  const list = Array.isArray(apiError?.errors) ? apiError.errors : Array.isArray(err?.errors) ? err.errors : [];
  const loginError = typeof apiError === "string" ? apiError : undefined;
  return {
    status: err?.response?.status ?? (typeof err?.code === "number" ? err.code : undefined),
    reasons: list.map((e) => e?.reason).filter(Boolean),
    message: String(loginError ?? apiError?.message ?? list[0]?.message ?? err?.message ?? "unknown error"),
  };
}
