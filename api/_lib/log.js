// Keeps buyer details and raw database errors out of the logs.

// Short single-line text with every email address removed.
export function safeText(value) {
  return String(value ?? "unknown error")
    .replace(/[^\s@"'<>(),;:]+@[^\s@"'<>(),;:]+/g, "[email]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

// A database error can quote the whole row, so only its code is logged.
export function dbCode(error) {
  return error?.code || "no response";
}
