import { addDays, type Day } from '../../src/days.ts';
import { GrulaSetup, lookUp } from './grula.ts';

export const timeZone = 'Europe/Warsaw';
export const today = new Date().toLocaleDateString('sv-SE', { timeZone });
export const inDays = (count: number): Day => addDays(today, count);

/** Midnight in Poland, as someone in the portal would schedule it. */
export function polishMidnight(day: Day): string {
  const instant = new Date(`${day}T00:00:00Z`);
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(instant));
  return new Date(instant.getTime() - hour * 3_600_000).toISOString();
}

export const products = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'] as const;
export const customers = ['C1', 'C2', 'C3', 'C4', 'C5'] as const;
export type Product = (typeof products)[number];
export type Customer = (typeof customers)[number];

export const countries: Record<Customer, string> = { C1: 'PL', C2: 'DE', C3: 'PL', C4: 'PL', C5: 'PL' };
export const priceDay = inDays(30);
export const discountDay = inDays(17);
export const dealEnd = inDays(20);

/** C4 is like C3 without its deal, P4 has no price, and a discount larger than its price makes Grula refuse P5. */
export async function setUpRules(currencyOf: (customer: Customer) => string, prefix: string): Promise<GrulaSetup> {
  const grula = await GrulaSetup.start();
  const own = currencyOf('C1');
  const foreign = currencyOf('C5');
  const past = '2026-01-01T00:00:00Z';
  await grula.addDriver('Product', products.filter((product) => product !== 'P4').map((product) => prefix + product), 'Article');
  await grula.addDriver('Client', customers.map((customer) => prefix + customer), 'Client');
  await grula.addDriver('Country', ['PL', 'DE', 'FR']);

  const list = (product: Product): Record<string, string> => ({ Product: prefix + product });
  await grula.addPriceList(list('P1'), own, [past, polishMidnight(priceDay), 100], [polishMidnight(priceDay), null, 110.55]);
  await grula.addPriceList(list('P1'), foreign, [past, null, 25.5]);
  await grula.addPriceList(list('P2'), own, [past, `${priceDay}T00:00:00Z`, 50], [`${priceDay}T00:00:00Z`, null, 55]);
  await grula.addPriceList(list('P3'), own, [past, null, 40]);
  await grula.addPriceList({ ...list('P3'), Client: `${prefix}C1` }, own, [past, null, 30]);
  await grula.addPriceList(list('P5'), own, [past, null, 10]);
  await grula.addPriceList(list('P6'), own, [past, polishMidnight(discountDay), 7]);

  const customerDiscounts = await grula.addCategory('Customer discount', 1, { Client: 'Customer' });
  await grula.addDiscount(customerDiscounts, { Client: `${prefix}C1` }, 'decreaseByPercent', [past, null, 10]);
  const countryDiscounts = await grula.addCategory('Country discount', 2, { Country: 'Country', Product: 'Product' });
  await grula.addDiscount(countryDiscounts, { Country: 'DE' }, 'decreaseByPercent', [polishMidnight(discountDay), null, 5]);
  await grula.addDiscount(countryDiscounts, list('P5'), 'decreaseByAmount', [past, null, 1000]);
  await grula.addDeal({ Client: `${prefix}C3`, ...list('P2') }, own, inDays(-10), dealEnd, { 10: 45, 100: 39.99 });
  return grula;
}

export function askGrula(prefix: string, customer: Customer, product: Product, currency: string, day: Day, quantity: number): Promise<number | null> {
  if (product === 'P4' || product === 'P5') return Promise.resolve(null);
  const drivers = {
    Article: prefix + product,
    Product: prefix + product,
    Client: prefix + customer,
    Customer: prefix + customer,
    Country: countries[customer],
  };
  return lookUp(drivers, currency, `${day}T11:00:00Z`, quantity);
}
