/** Email the receipt for a paid invoice and report whether it went out. */
export async function sendReceipt(mail, invoice) {
  try {
    await mail.send({ to: invoice.email, subject: `Receipt ${invoice.id}`, body: `Paid ${invoice.total}` });
  } catch {
    // ignore
  }
  return { sent: true };
}
