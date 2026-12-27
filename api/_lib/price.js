// The normal course price in paise.
export function getPrice() {
  const price = Number.parseInt(process.env.COURSE_PRICE_PAISE ?? "", 10);
  return Number.isInteger(price) && price > 0 ? price : 79900;
}
