// Wording approved by: pending founder review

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

// Internal: goes to the team, never to the buyer.
export function accessAlertEmail(order) {
  const whatsappUrl = `https://wa.me/${String(order.phone ?? "").replace(/\D/g, "")}`;
  const details = [
    ["Name", order.name],
    ["Phone", order.phone],
    ["WhatsApp", whatsappUrl],
    ["Email entered", order.email],
    ["Amount", `\u20b9${order.amount_paise / 100}`],
    ["Razorpay payment ID", order.razorpay_payment_id],
    ["Razorpay order ID", order.razorpay_order_id],
    ["Reason", order.access_error || "unknown (see the Vercel logs)"],
  ].map(([label, value]) => [label, oneLine(value)]);
  const steps = [
    "Ask the buyer on WhatsApp for their correct Gmail or Google account email.",
    "In Supabase, open the orders table, correct the email in this row and set access_error to NULL.",
    "Access is retried automatically, normally within 30 minutes.",
  ];

  const subject = `Paid but no access: ${oneLine(order.name)}`;
  const text =
    `This buyer has paid but did not get course access.\n\n` +
    details.map(([label, value]) => `${label}: ${value}\n`).join("") +
    `\nWhat to do:\n` +
    steps.map((step, i) => `${i + 1}. ${step}\n`).join("");
  const html = page(
    `<p>This buyer has paid but did not get course access.</p>` +
    `<p>${details
      .map(([label, value]) =>
        value === whatsappUrl
          ? `${label}: <a href="${esc(value)}">${esc(value)}</a>`
          : `${label}: ${esc(value)}`
      )
      .join("<br>")}</p>` +
    `<p>What to do:</p><ol>${steps.map((step) => `<li>${esc(step)}</li>`).join("")}</ol>`
  );
  return { subject, text, html };
}
