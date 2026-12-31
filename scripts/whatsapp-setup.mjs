// WhatsApp setup, run by hand on your own computer. Not part of the website (see .vercelignore).
//   node --env-file=.env scripts/whatsapp-setup.mjs check          reads only, changes nothing
//   node --env-file=.env scripts/whatsapp-setup.mjs register       registers our number and connects the webhooks
//   node --env-file=.env scripts/whatsapp-setup.mjs test <phone>   sends the course_access template to one phone
//   node --env-file=.env scripts/whatsapp-setup.mjs queue          lists the reminders and offers that would go out now, for orders and leads
//   node --env-file=.env scripts/whatsapp-setup.mjs queue test     the same in test mode. queue sends and changes nothing
// Nothing is tried twice: Meta allows only 10 registration tries for a number in 72 hours.
import readline from "node:readline/promises";
import { callGraph, isOptedOut } from "../api/_lib/whatsapp.js";
import { normalizePhone } from "../api/_lib/phone.js";
import { getSupabase } from "../api/_lib/supabase.js";
import { dbCode } from "../api/_lib/log.js";

const OUR_NUMBER = "+919778745726";
const SUPPORT_NUMBER = "+917306338097"; // never touch it
const SUPPORT_ACCOUNT_ID = "601982462991779"; // never touch it
const TEST_TEMPLATE = "course_access";
const SECRETS = ["WHATSAPP_TOKEN", "WHATSAPP_PIN", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN"];

class Stop extends Error {}

function env(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Stop(`${name} is empty in .env.`);
  return value;
}

function hideSecrets(text) {
  return SECRETS.map((name) => process.env[name]?.trim())
    .filter(Boolean)
    .reduce((out, secret) => out.replaceAll(secret, "[hidden]"), String(text));
}

async function graph(what, path, options) {
  const result = await callGraph(path, options);
  if (result.ok) return result.data;
  throw new Stop(
    result.code === "no_response"
      ? `${what}: no answer from Meta. It may still have worked. Run check before you try again.`
      : `${what}: Meta refused. Error ${result.code}: ${result.message ?? "no message"}`
  );
}

async function confirmYes(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const closed = new Promise((resolve) => rl.once("close", () => resolve("")));
  const answer = await Promise.race([rl.question(`${question}\nType YES to continue: `), closed]);
  rl.close();
  if (answer.trim() !== "YES") throw new Stop("Stopped. Nothing was changed.");
}

function getAccountId() {
  const id = env("WHATSAPP_BUSINESS_ACCOUNT_ID");
  if (id === SUPPORT_ACCOUNT_ID) throw new Stop("Refused: this is the account of our support number.");
  if (!/^\d+$/.test(id)) throw new Stop("WHATSAPP_BUSINESS_ACCOUNT_ID must have digits only.");
  return id;
}

async function findOurNumber(accountId) {
  const fields = "id,display_phone_number,verified_name,status,code_verification_status";
  const { data = [] } = await graph("Read phone numbers", `${accountId}/phone_numbers?fields=${fields}&limit=100`);
  const digits = (number) => `+${String(number.display_phone_number).replace(/\D/g, "")}`;
  if (data.some((number) => digits(number) === SUPPORT_NUMBER)) {
    throw new Stop("Refused: our support number is in this account.");
  }
  const found = data.find((number) => digits(number) === OUR_NUMBER);
  if (!found) throw new Stop(`${OUR_NUMBER} is not in account ${accountId}.`);
  return found;
}

function show(number) {
  console.log(`Number:          ${number.display_phone_number}`);
  console.log(`Name:            ${number.verified_name ?? "not given"}`);
  console.log(`Phone number ID: ${number.id}`);
  console.log(`Status:          ${number.status ?? "not given"}`);
  console.log(`Verified:        ${number.code_verification_status ?? "not given"}`);
}

async function check() {
  const number = await findOurNumber(getAccountId());
  show(number);
  // Meta does not give this field to every app, so it is asked for on its own.
  const name = await callGraph(`${number.id}?fields=name_status`);
  console.log(`Name status:     ${name.data?.name_status ?? `not given (error ${name.code ?? "none"})`}`);
}

async function register() {
  const accountId = getAccountId();
  env("WHATSAPP_TOKEN");
  const pin = env("WHATSAPP_PIN");
  if (!/^\d{6}$/.test(pin)) throw new Stop("WHATSAPP_PIN must be exactly 6 digits.");
  const number = await findOurNumber(accountId);
  show(number);

  const registered = number.status === "CONNECTED";
  await confirmYes(
    registered
      ? "\nThis number is already registered. Only the webhooks of this account will be connected to our app."
      : "\nThis registers the number above, and then connects this account's webhooks to our app."
  );
  if (!registered) {
    await graph("Register", `${number.id}/register`, { method: "POST", body: { messaging_product: "whatsapp", pin } });
    console.log("Registered.");
  }
  await graph("Connect webhooks", `${accountId}/subscribed_apps`, { method: "POST" });
  console.log("Webhooks connected.");
}

// The template's own example values, in the format for sending. Meta refuses a message with a value missing.
function exampleComponents({ parameter_format: format, components = [] }) {
  const values = (named, positional) =>
    format?.toUpperCase() === "NAMED"
      ? (named ?? []).map((p) => ({ type: "text", parameter_name: p.param_name, text: p.example }))
      : (positional ?? []).map((text) => ({ type: "text", text }));
  const out = [];
  for (const { type, format: headerFormat, example, buttons = [] } of components) {
    let parameters = [];
    if (type === "HEADER") {
      if (headerFormat !== "TEXT") throw new Stop("This template has a picture, video or file on top. This script cannot send it.");
      parameters = values(example?.header_text_named_params, example?.header_text);
    }
    if (type === "BODY") parameters = values(example?.body_text_named_params, example?.body_text?.[0]);
    if (parameters.length) out.push({ type: type.toLowerCase(), parameters });

    buttons.forEach((button, index) => {
      if (button.type !== "URL" || !button.url.includes("{{")) return;
      const [start] = button.url.split("{{");
      const value = String(button.example?.[0] ?? "");
      const text = value.startsWith(start) ? value.slice(start.length) : value;
      const name = button.url.match(/\{\{([a-z_]\w*)\}\}/)?.[1];
      out.push({
        type: "button",
        sub_type: "url",
        index: String(index),
        parameters: [{ type: "text", ...(name && { parameter_name: name }), text }],
      });
    });
  }
  return out;
}

async function test(rawPhone) {
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new Stop("Give one Indian mobile number, for example: test 9876543210");
  if (phone === SUPPORT_NUMBER) throw new Stop("Refused: this is our support number.");
  const accountId = getAccountId();
  const number = await findOurNumber(accountId);

  const { data = [] } = await graph(
    "Read template",
    `${accountId}/message_templates?name=${TEST_TEMPLATE}&fields=name,language,status,parameter_format,components`
  );
  const template = data.find((t) => t.name === TEST_TEMPLATE && t.language === "en");
  if (!template) throw new Stop(`There is no ${TEST_TEMPLATE} template in language "en".`);
  if (template.status !== "APPROVED") throw new Stop(`The ${TEST_TEMPLATE} template is not approved. Its status: ${template.status}`);
  const components = exampleComponents(template);

  let optedOut;
  try {
    optedOut = await isOptedOut(phone);
  } catch {
    throw new Stop("Could not read the opt out list. Run migration 009 first, and check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.");
  }
  if (optedOut) throw new Stop("Refused: this phone has opted out.");

  await confirmYes(`\nThis sends ${TEST_TEMPLATE}, with its example values, from ${OUR_NUMBER} to ${phone}.`);
  await graph("Send", `${number.id}/messages`, {
    method: "POST",
    body: {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: phone,
      type: "template",
      template: { name: TEST_TEMPLATE, language: { code: "en" }, components },
    },
  });
  console.log("WhatsApp accepted the message. Check the phone.");
}

// Asks only the database. The cron also asks Razorpay, and checks everything again right before it sends.
async function queue(mode) {
  env("SUPABASE_URL");
  env("SUPABASE_SERVICE_ROLE_KEY");
  const now = new Date();
  const read = (name) => getSupabase().rpc(name, { p_mode: mode, p_now: now.toISOString() });
  const [orders, leads] = await Promise.all([read("whatsapp_queue"), read("whatsapp_lead_queue")]);
  const error = orders.error ?? leads.error;
  if (error) throw new Stop(`Could not read the queue (${dbCode(error)}). Run migrations 010 and 011 first, and check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.`);
  const time = now.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
  console.log(`Reminders and offers for ${mode} orders and leads, ${time} IST. Nothing is sent.\n`);
  const all = [
    ...orders.data.map((row) => ({ ...row, what: row.razorpay_order_id ?? `row ${row.order_id}` })),
    // Only the start of the ID: whoever knows all of it can change the lead.
    ...leads.data.map((row) => ({ ...row, template: "checkout_reminder", what: `lead ${row.lead_id.slice(0, 8)}` })),
  ];
  const rows = all.slice(0, all[0]?.room);
  for (const { template, what, phone } of rows) {
    console.log(`${template.padEnd(18)} ${what}  phone ends in ${phone.slice(-2)}`);
  }
  console.log(rows.length ? `\n${rows.length} would go out now.` : "None would go out now.");
  console.log('This is the list for WHATSAPP_ENABLED "true". With "test", only the test number gets a message.');
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "check" && !args.length) {
    env("WHATSAPP_TOKEN");
    await check();
  } else if (command === "register" && !args.length) await register();
  else if (command === "test" && args.length) {
    env("WHATSAPP_TOKEN");
    await test(args.join(""));
  } else if (command === "queue" && (!args.length || (args.length === 1 && args[0] === "test"))) {
    await queue(args[0] ?? "live");
  } else throw new Stop("Use one of: check, register, test <phone>, queue, queue test");
} catch (err) {
  console.error(hideSecrets(err instanceof Stop ? err.message : `Unexpected error: ${err?.message}`));
  process.exitCode = 1;
}
