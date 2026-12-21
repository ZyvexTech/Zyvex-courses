// Wording approved by: pending founder review

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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
