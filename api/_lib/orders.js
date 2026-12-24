// Shared reads and writes on the orders table.
import { getSupabase } from "./supabase.js";
import { dbCode } from "./log.js";
import { filterByMode, orderMode } from "./mode.js";

// Thrown for a failed database call, so the webhook returns 500 and Razorpay retries.
export class DbError extends Error {
  constructor(step, cause) {
    super(`database error: ${step} (${dbCode(cause)})`);
  }
}

export async function findOrder(razorpayOrderId, column = "razorpay_order_id") {
  const { data, error } = await getSupabase().from("orders").select("*").eq(column, razorpayOrderId).maybeSingle();
  if (error) throw new DbError("find order", error);
  return data;
}

// Never throws: a failed write is logged and reported as false.
export async function updateRow(id, fields, step) {
  const { error } = await getSupabase().from("orders").update(fields).eq("id", id);
  if (error) {
    console.error(`orders: could not save ${step}`, { rowId: id, code: dbCode(error) });
    return false;
  }
  return true;
}

// Another paid order, in the same mode, with the same email (or the same Drive permission).
export async function otherPaidOrder(order, column = "email") {
  const query = getSupabase()
    .from("orders")
    .select("*")
    .eq("status", "paid")
    .eq(column, order[column])
    .neq("id", order.id);
  const { data, error } = await filterByMode(query, orderMode(order)).limit(1);
  if (error) throw new DbError("find other paid order", error);
  return data[0] ?? null;
}
