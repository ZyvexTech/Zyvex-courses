// A name goes into messages to the person whose number or email was typed, so it must not carry someone's link,
// email address or phone number.
const LINK_RE = /[/@<>]|\d{5}|www\.|\.(?:com|in|co|net|org|io|me|ly|link|xyz|shop|site|top|info)\b/i;

export function hasLink(name) {
  return LINK_RE.test(name);
}
