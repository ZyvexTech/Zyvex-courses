// Wording approved by: pending founder review
import { hasLink } from "./names.js";

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// One line of plain text: buyer input cannot add lines to the plain text version.
function oneLine(value) {
  return String(value ?? "").replace(/[\s\x00-\x1f\x7f]+/g, " ").trim();
}

function page(body) {
  return `<!DOCTYPE html><html><body>${body}</body></html>`;
}

export function accessEmail({ name, email, folderUrl, supportWhatsapp }) {
  const subject = "Your access to the Claude video editor setup";
  const text =
    `Hi ${name},\n\n` +
    `Thanks for your purchase. Your course folder is ready:\n${folderUrl}\n\n` +
    `Open it while signed in to this Google account: ${email}\n` +
    `It has the setup video, the guide PDF with the 9 prompts, and the starter kit. You can download everything.\n\n` +
    `Need help? Reply to this email or WhatsApp us at ${supportWhatsapp}.\n\n` +
    `Zyvex Tech`;
  const html = page(
    `<p>Hi ${esc(name)},</p>` +
    `<p>Thanks for your purchase. Your course folder is ready:<br><a href="${esc(folderUrl)}">${esc(folderUrl)}</a></p>` +
    `<p>Open it while signed in to this Google account: ${esc(email)}<br>` +
    `It has the setup video, the guide PDF with the 9 prompts, and the starter kit. You can download everything.</p>` +
    `<p>Need help? Reply to this email or WhatsApp us at ${esc(supportWhatsapp)}.</p>` +
    `<p>Zyvex Tech</p>`
  );
  return { subject, text, html };
}

export function notGoogleEmail({ name, email, supportWhatsapp }) {
  // supportWhatsapp is accepted but the approved wording does not use it.
  const subject = "Action needed to open your course";
  const text =
    `Hi ${name}, your payment was successful, but ${email} is not a Google account, so the course folder can't be shared with it. ` +
    `Reply to this email with your Gmail or Google account address and we'll give you access.\n\n` +
    `Zyvex Tech`;
  const html = page(
    `<p>Hi ${esc(name)}, your payment was successful, but ${esc(email)} is not a Google account, so the course folder can't be shared with it. ` +
    `Reply to this email with your Gmail or Google account address and we'll give you access.</p>` +
    `<p>Zyvex Tech</p>`
  );
  return { subject, text, html };
}

// The invoice itself is attached as a PDF.
export function invoiceEmail({ name, number, supportWhatsapp }) {
  const subject = "Your invoice from Zyvex Tech";
  const text =
    `Hi ${name},\n\n` +
    `Thanks for your purchase. Your invoice ${number} is attached as a PDF.\n\n` +
    `Need help? Reply to this email or WhatsApp us at ${supportWhatsapp}.\n\n` +
    `Zyvex Tech`;
  const html = page(
    `<p>Hi ${esc(name)},</p>` +
    `<p>Thanks for your purchase. Your invoice ${esc(number)} is attached as a PDF.</p>` +
    `<p>Need help? Reply to this email or WhatsApp us at ${esc(supportWhatsapp)}.</p>` +
    `<p>Zyvex Tech</p>`
  );
  return { subject, text, html };
}

// For someone who tapped Pay but did not finish. Only the link in the HTML version carries the tags.
// Nobody has confirmed this email address, so a name with a link, email address or phone number is left out.
export function paymentReminderEmail({ name, pricePaise, supportWhatsapp }) {
  const subject = "Your payment didn't finish";
  const url = "https://build.zyvextech.co/checkout";
  const taggedUrl = `${url}?utm_source=email&utm_medium=reminder&utm_campaign=payment_reminder`;
  const price = `\u20b9${pricePaise / 100}`;
  const cleanName = oneLine(name);
  const greeting = hasLink(cleanName) ? "Hi," : `Hi ${cleanName},`;
  const text =
    `${greeting}\n\n` +
    `You started an order for AI Video Editing With Claude, but the payment didn't finish, so we couldn't give you access.\n\n` +
    `You can complete it here:\n${url}\n\n` +
    `It's ${price}, paid once. You get the course folder by email right after payment.\n\n` +
    `If money was taken from your account, don't pay again. Reply to this email and we'll check it.\n\n` +
    `Need help? WhatsApp us at ${supportWhatsapp}.\n\n` +
    `Zyvex Tech`;
  const html = page(
    `<p>${esc(greeting)}</p>` +
    `<p>You started an order for AI Video Editing With Claude, but the payment didn't finish, so we couldn't give you access.</p>` +
    `<p>You can complete it here:<br><a href="${esc(taggedUrl)}">${url}</a></p>` +
    `<p>It's ${price}, paid once. You get the course folder by email right after payment.</p>` +
    `<p>If money was taken from your account, don't pay again. Reply to this email and we'll check it.</p>` +
    `<p>Need help? WhatsApp us at ${esc(supportWhatsapp)}.</p>` +
    `<p>Zyvex Tech</p>`
  );
  return { subject, text, html };
}

// Internal: goes to the team, never to the buyer.
// order: the orders row, when there is one. details: extra [label, value] lines. steps: what to do.
export function teamAlertEmail({ subject, intro, problem, order, orderId, paymentId, details = [], steps = [] }) {
  const whatsappUrl = order && `https://wa.me/${String(order.phone ?? "").replace(/\D/g, "")}`;
  const lines = [
    ...(order
      ? [
          ["Name", order.name],
          ["Phone", order.phone],
          ["WhatsApp", whatsappUrl],
          ["Email entered", order.email],
          ["Amount", `\u20b9${order.amount_paise / 100}`],
        ]
      : []),
    ["Razorpay payment ID", paymentId],
    ["Razorpay order ID", orderId],
    ...details,
  ]
    .map(([label, value]) => [label, oneLine(value)])
    .filter(([, value]) => value);

  const opening = intro ?? problem;
  const text =
    `${opening}\n\n` +
    lines.map(([label, value]) => `${label}: ${value}\n`).join("") +
    `\nWhat to do:\n` +
    steps.map((step, i) => `${i + 1}. ${step}\n`).join("");
  const html = page(
    `<p>${esc(opening)}</p>` +
    `<p>${lines
      .map(([label, value]) =>
        value === whatsappUrl
          ? `${label}: <a href="${esc(value)}">${esc(value)}</a>`
          : `${label}: ${esc(value)}`
      )
      .join("<br>")}</p>` +
    `<p>What to do:</p><ol>${steps.map((step) => `<li>${esc(step)}</li>`).join("")}</ol>`
  );
  return { subject: oneLine(subject), text, html };
}
