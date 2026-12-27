const PHONE_RE = /^(?:\+91|91|0)?([6-9]\d{9})$/;

// Every Indian mobile number in one format, +91XXXXXXXXXX. Null when it is not one.
export function normalizePhone(raw) {
  const compact = (typeof raw === "string" ? raw : "").replace(/[\s-]/g, "");
  const match = compact.match(PHONE_RE);
  return match ? `+91${match[1]}` : null;
}
