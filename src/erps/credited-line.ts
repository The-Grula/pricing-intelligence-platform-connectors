export interface CreditableLine {
  id: string;
  product: string;
  quantity: number;
  amount: number;
  orderLine?: string;
}

const priceTolerance = 0.005;

function getPrice({ quantity, amount }: CreditableLine): number {
  return quantity === 0 ? 0 : amount / quantity;
}

/**
 * A credit note names the invoice, but not which of its lines. Returns the invoice line for each credit line. A credit line
 * that could belong to several different ones is missing.
 */
export function findCreditedLines(credits: CreditableLine[], invoice: CreditableLine[]): Map<string, string> {
  const found = new Map<string, string>();
  const taken = new Set<string>();

  for (const credit of credits) {
    const ofOrderLine = invoice.filter(({ orderLine }) => orderLine !== undefined && orderLine === credit.orderLine);
    const ofProduct = invoice.filter(({ product }) => product === credit.product);
    const ofPrice = ofProduct.filter((line) => Math.abs(getPrice(line) - getPrice(credit)) < priceTolerance);
    // Lines with the same product, price and quantity are interchangeable, as long as each is credited only once.
    const same = ofPrice.filter(({ id, quantity }) => quantity === credit.quantity && !taken.has(id)).slice(0, 1);
    const [line] = [ofOrderLine, ofProduct, same, ofPrice].find(({ length }) => length === 1) ?? [];
    if (!line) continue;
    found.set(credit.id, line.id);
    taken.add(line.id);
  }

  return found;
}
