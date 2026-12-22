// The WhatsApp reminder will be implemented here later, and must only go to rows with whatsapp_consent = true.
export async function sendDroppedReminder(order) {
  console.log("sendDroppedReminder: not configured yet", order.id);
  return { sent: false };
}
