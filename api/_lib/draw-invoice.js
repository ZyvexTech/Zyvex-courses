// Draws the one page course invoice. Approved design: keep positions, sizes, colours and wording as they are.
// All values come from the saved invoice row. Amounts are in paise.
import PDFDocument from "pdfkit";

const COLOR = { dark: "#024437", accent: "#007a73", ink: "#0b1414", muted: "#4b615e", line: "#d3dedc", card: "#F3F8F8" };
const LEFT = 48;
const RIGHT = 547;
const WIDTH = RIGHT - LEFT;
const BUYER_X = 310;

const SELLER =
  "Fidus, M-19 Meleripadam Road\nPanniyankara, Kallai, Kozhikode\nKerala 673003, India\ncourse@zyvextech.co\n+91 73063 38097";

function money(paise) {
  return `\u20b9${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen",
  "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

// Whole rupees, 1 to 99,999.
function spell(n) {
  const rest = (base) => (n % base ? ` ${spell(n % base)}` : "");
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + rest(10);
  if (n < 1000) return `${ONES[Math.floor(n / 100)]} Hundred${rest(100)}`;
  return `${spell(Math.floor(n / 1000))} Thousand${rest(1000)}`;
}

// fonts: { regular, medium, semibold } and logo are file paths or Buffers.
// invoice: { number, invoiceDate, paymentDate, method, name, email, phone, pricePaise, discountPaise, paymentId, orderId }
// Returns a Promise of the PDF as a Buffer.
export function drawInvoice(invoice, { fonts, logo }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 0,
      font: fonts.regular,
      info: { Title: `Invoice ${invoice.number}`, Author: "Zyvex LLP" },
    });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.registerFont("regular", fonts.regular).registerFont("medium", fonts.medium).registerFont("semibold", fonts.semibold);

    // Writes text and returns the y position below it.
    const text = (value, x, y, { font = "regular", size = 10, color = COLOR.ink, width = 240, align = "left", gap = 3 } = {}) => {
      doc.font(font).fontSize(size).fillColor(color).text(value, x, y, { width, align, lineGap: gap });
      return doc.y;
    };
    const rule = (y, color = COLOR.line, thickness = 0.8) =>
      doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(thickness).strokeColor(color).stroke();
    const label = (value, x, y, options = {}) => text(value, x, y, { font: "semibold", size: 9.5, color: COLOR.accent, ...options });

    // A name with letters the font does not have, such as Malayalam or emoji, would print as empty boxes.
    doc.font("semibold");
    const canPrint = [...invoice.name].every((char) => doc._font.font.hasGlyphForCodePoint(char.codePointAt(0)));
    const buyer = canPrint ? invoice.name : invoice.email;
    const total = invoice.pricePaise - invoice.discountPaise;

    // Header
    doc.rect(0, 0, 596, 8).fill(COLOR.dark);
    doc.image(logo, LEFT, 44, { width: 148 });
    text("Invoice", RIGHT - 240, 42, { font: "semibold", size: 28, align: "right", color: COLOR.dark });
    text(invoice.number, RIGHT - 240, 78, { font: "medium", size: 10.5, align: "right", color: COLOR.muted });

    // Seller and buyer
    let y = 116;
    rule(y);
    y += 18;
    label("From", LEFT, y);
    label("Billed to", BUYER_X, y);
    y += 17;
    const sellerEnd = text(SELLER, LEFT, text("Zyvex LLP", LEFT, y, { font: "semibold", size: 12 }) + 2, { color: COLOR.muted });
    const buyerStyle = { width: RIGHT - BUYER_X, color: COLOR.muted };
    let buyerEnd = text(buyer, BUYER_X, y, { font: "semibold", size: 12, width: RIGHT - BUYER_X }) + 2;
    if (canPrint) buyerEnd = text(invoice.email, BUYER_X, buyerEnd, buyerStyle);
    buyerEnd = text(invoice.phone, BUYER_X, buyerEnd, buyerStyle);

    // Dates and status
    y = Math.max(sellerEnd, buyerEnd) + 16;
    doc.roundedRect(LEFT, y, WIDTH, 56, 8).fill(COLOR.card);
    const facts = [["Invoice date", invoice.invoiceDate], ["Payment date", invoice.paymentDate], ["Paid by", invoice.method], ["Status", "Paid"]];
    facts.forEach(([name, value], i) => {
      const x = LEFT + 18 + i * (WIDTH / 4);
      text(name, x, y + 13, { size: 9, color: COLOR.muted, width: 110 });
      text(value, x, y + 28, { font: "semibold", size: 10.5, width: 110, color: name === "Status" ? COLOR.accent : COLOR.ink });
    });

    // Item
    y += 78;
    label("Item", LEFT, y);
    label("Qty", 330, y, { width: 40, align: "right" });
    label("Price", 382, y, { width: 70, align: "right" });
    label("Amount", RIGHT - 90, y, { width: 90, align: "right" });
    y += 20;
    rule(y, COLOR.dark, 1.2);
    y += 16;
    text("AI Video Editing With Claude", LEFT, y, { font: "semibold", size: 11 });
    text("1", 330, y, { width: 40, align: "right" });
    text(money(invoice.pricePaise), 382, y, { width: 70, align: "right" });
    text(money(invoice.pricePaise), RIGHT - 90, y, { width: 90, align: "right" });
    y = text("Digital course. Setup video, guide PDF and starter kit, shared through Google Drive.", LEFT, y + 18, {
      color: COLOR.muted, size: 9.5, width: 250,
    });
    y += 14;
    rule(y);
    y += 16;

    // Totals
    const totalsTop = y;
    const row = (name, value, options = {}) => {
      text(name, 330, y, { width: 120, color: COLOR.muted, ...options });
      text(value, RIGHT - 100, y, { width: 100, align: "right", ...options });
      y += 22;
    };
    if (invoice.discountPaise) {
      row("Subtotal", money(invoice.pricePaise));
      row("Offer discount", `- ${money(invoice.discountPaise)}`);
    }
    text("Total", 330, y, { width: 120, font: "semibold", size: 12 });
    text(money(total), RIGHT - 100, y, { width: 100, align: "right", font: "semibold", size: 12 });
    y += 22;
    row("Amount paid", money(total));
    row("Balance due", money(0));
    text("Total in words", LEFT, totalsTop, { size: 9, color: COLOR.muted });
    text(`Rupees ${spell(total / 100)} Only`, LEFT, totalsTop + 15, { font: "medium", width: 250 });

    // Payment
    y += 10;
    rule(y);
    y += 16;
    label("Payment details", LEFT, y);
    y += 19;
    for (const [name, value] of [["Payment ID", invoice.paymentId], ["Order ID", invoice.orderId], ["Payment partner", "Razorpay"]]) {
      text(name, LEFT, y, { color: COLOR.muted, width: 110 });
      text(value, LEFT + 115, y, { font: "medium", width: 300 });
      y += 18;
    }
    y += 16;
    label("Notes", LEFT, y);
    text(
      "Thank you for your purchase. This invoice is fully paid, so nothing more is due.\nFor refunds, see build.zyvextech.co/refund",
      LEFT, y + 17, { color: COLOR.muted, width: WIDTH, gap: 4 }
    );

    // Footer
    rule(778);
    const small = { size: 8.5, color: COLOR.muted };
    text("Zyvex LLP (formerly known as SYED AHAMMED VISION AI LLP). Brand: Zyvex Tech", LEFT, 790, { ...small, width: 380 });
    text("build.zyvextech.co", RIGHT - 140, 790, { ...small, width: 140, align: "right" });
    text("This is a computer generated invoice and needs no signature.", LEFT, 803, { ...small, width: 380 });
    doc.end();
  });
}
