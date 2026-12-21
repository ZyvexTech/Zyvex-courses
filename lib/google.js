// Google APIs as course@zyvextech.co, using a one-time OAuth refresh token.
import { google } from "googleapis";
import { requireEnv } from "./env.js";

const REDIRECT_URI = "https://developers.google.com/oauthplayground";

let auth;

function getAuth() {
  if (!auth) {
    auth = new google.auth.OAuth2(
      requireEnv("GOOGLE_OAUTH_CLIENT_ID"),
      requireEnv("GOOGLE_OAUTH_CLIENT_SECRET"),
      REDIRECT_URI
    );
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
