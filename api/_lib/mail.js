// Builds and sends one email through Gmail.
import crypto from "node:crypto";
import { getGmail, googleCall } from "./google.js";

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

// Throws when Gmail refuses the email or does not answer within timeoutMs.
export async function sendEmail({ from, to, subject, text, html, timeoutMs }) {
  const raw = buildRawMessage({ from, to, subject, text, html });
  await googleCall(timeoutMs, (options) =>
    getGmail().users.messages.send({ userId: "me", requestBody: { raw } }, options)
  );
}
