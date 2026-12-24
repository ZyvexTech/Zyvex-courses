// Test and live orders share one table. An order may only be used with the kind of Razorpay key it was created with.

export function serverMode() {
  const key = process.env.RAZORPAY_KEY_ID ?? "";
  if (key.startsWith("rzp_live_")) return "live";
  if (key.startsWith("rzp_test_")) return "test";
  return null;
}

// undefined: the column does not exist yet (migration 005 not run), so there is nothing to compare.
// An old row with an empty mode counts as test.
export function orderMode(order) {
  if (order.mode === undefined) return undefined;
  return order.mode === "live" ? "live" : "test";
}

export function modeMatches(order) {
  const mode = orderMode(order);
  return mode === undefined || mode === serverMode();
}

// Limits a query to one mode. mode undefined (no column) leaves the query as it is.
export function filterByMode(query, mode) {
  if (mode === undefined) return query;
  return mode === "live" ? query.eq("mode", "live") : query.or("mode.eq.test,mode.is.null");
}

let columnExists = false;

export async function hasModeColumn(supabase) {
  if (columnExists) return true;
  const { error } = await supabase.from("orders").select("mode").limit(1);
  if (!error) {
    columnExists = true;
    return true;
  }
  if (isMissingColumn(error)) {
    console.warn("mode: orders.mode does not exist, test and live orders are not separated. Run migration 005.");
    return false;
  }
  throw error;
}

// 42703 comes from Postgres, PGRST204 from the Supabase API.
export function isMissingColumn(error) {
  return error?.code === "42703" || error?.code === "PGRST204";
}
