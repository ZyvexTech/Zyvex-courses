// The payment reminder email, run by hand on your own computer. Not part of the website (see .vercelignore).
//   node --env-file=.env scripts/payment-email.mjs queue          lists who would get the email now, for live orders
//   node --env-file=.env scripts/payment-email.mjs queue test     the same for test orders. queue sends and changes nothing
//   node --env-file=.env scripts/payment-email.mjs test <email>   sends the email once to that address, after you type yes
import readline from "node:readline/promises";
import { buildPaymentEmail, MAX_PER_RUN, readPaymentEmailQueue } from "../api/_lib/payment-email.js";
import { sendEmail } from "../api/_lib/mail.js";
import { googleError } from "../api/_lib/google.js";
import { safeText } from "../api/_lib/log.js";

const EMAIL_RE = /^[^\s@,;<>"']+@[^\s@,;<>"']+\.[^\s@,;<>"']{2,}$/;
const TEST_NAME = "Test";

class Stop extends Error {}

// Asks only the database. The cron also asks Razorpay, and checks everything again right before it sends.
async function queue(mode) {
  const rows = await readPaymentEmailQueue(mode);
  const now = rows.slice(0, Math.min(MAX_PER_RUN, rows[0]?.room ?? 0));
  const time = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
  console.log(`Payment reminder emails for ${mode} orders, ${time} IST. Nothing is sent.\n`);
  for (const row of now) {
    console.log(`${row.razorpay_order_id ?? `row ${row.order_id}`}  email starts with ${row.email.slice(0, 2)}`);
  }
  console.log(now.length ? `\n${now.length} would go out now.` : "None would go out now.");
  if (rows.length > now.length) console.log(`${rows.length - now.length} more would wait for a later run.`);
  console.log('This is the list for PAYMENT_EMAIL_ENABLED "true". With "test", only PAYMENT_EMAIL_TEST_TO gets the email.');
}

async function test(to) {
  if (!EMAIL_RE.test(to)) throw new Stop("Give one email address, for example: test name@gmail.com");
  const email = buildPaymentEmail(TEST_NAME);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const closed = new Promise((resolve) => rl.once("close", () => resolve("")));
  const answer = await Promise.race([rl.question(`This sends "${email.subject}" to ${to}.\nType yes to continue: `), closed]);
  rl.close();
  if (answer.trim().toLowerCase() !== "yes") throw new Stop("Stopped. Nothing was sent.");
  await sendEmail({ ...email, to });
  console.log("Gmail accepted the email. Check the inbox and the spam folder.");
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "queue" && (!args.length || (args.length === 1 && args[0] === "test"))) await queue(args[0] ?? "live");
  else if (command === "test" && args.length === 1) await test(args[0]);
  else throw new Stop("Use one of: queue, queue test, test <email>");
} catch (err) {
  console.error(err instanceof Stop ? err.message : `Error: ${safeText(googleError(err).message)}`);
  process.exitCode = 1;
}
