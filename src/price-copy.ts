import { createHash } from 'node:crypto';
import { chunk, mapConcurrently } from './concurrency.ts';
import type { DriverMapping } from './config.ts';
import { addDays, type Day, noonOf } from './days.ts';
import type { ErpCustomer, ErpProduct, ErpRecord, PriceRow } from './erps/erp.ts';
import { invalidInput, stopped } from './errors.ts';
import type { GrulaClient, LookedUpPrice, PriceLookup } from './grula/client.ts';
import { type DriverValue, normalizeValue, readRules, Rulebook } from './grula/rulebook.ts';
import { HttpError } from './http.ts';
import { type PricePeriod, toRows } from './timeline.ts';

export const daysAhead = 90;
const pricesPerLookup = 100;
const parallelLookups = 4;
const maxPlanAttempts = 3;
/** One price that can't be calculated, such as with a discount larger than the price, makes Grula refuse the whole request. */
const refusedStatuses = [400, 500];
const refusedPriceRetryMilliseconds = 5_000;
/** Grula ignores driver names it doesn't know, but caches by them. An unknown name gets a price that an old cache entry would hide. */
const cacheBypassName = 'Grula connector: Pricing Version';

export interface UnmatchedValue {
  driver: string;
  driverId: string;
  value: string;
  name: string;
  source: 'customer' | 'product';
  codes: string[];
}

export interface MissingPrice {
  priceList: string;
  product: string;
  from: Day;
  to: Day | null;
  reason: string;
}

export interface PriceGroup {
  priceList: string;
  currency: string;
  customers: ErpCustomer[];
  rowsByProduct: Map<string, PriceRow[]>;
}

export interface PriceCopy {
  pricingVersion: number;
  today: Day;
  groups: PriceGroup[];
  unmatched: UnmatchedValue[];
  missing: MissingPrice[];
  lookups: number;
}

export interface PriceCopyRequest {
  client: GrulaClient;
  drivers: Record<string, DriverMapping>;
  customers: ErpCustomer[];
  products: ErpProduct[];
  today: Day;
  timeZone: string;
  sleep: (milliseconds: number) => Promise<void>;
}

interface Lookup {
  values: DriverValue[];
  currency: string;
  day: Day;
  quantity: number;
}

type Answer = { price: number } | { reason: string; error?: HttpError };

class PricingChangedMeanwhile extends Error {}

function toLookupKey({ values, currency, day, quantity }: Lookup): string {
  return JSON.stringify([values, currency, day, quantity]);
}

function nameOfPriceList(currency: string, values: DriverValue[]): string {
  const hash = createHash('sha256').update(JSON.stringify([currency, values])).digest('hex');
  return `Grula ${currency} ${hash.slice(0, 8)}`;
}

export function isCopiedPriceListName(name: string): boolean {
  return /^Grula [A-Z]{3} [0-9a-f]{8}$/.test(name);
}

interface MappedDriver {
  driverId: string;
  name: string;
  mapping: Exclude<DriverMapping, { leaveOut: true }>;
}

function mapDrivers(rulebook: Rulebook, drivers: Record<string, DriverMapping>): MappedDriver[] {
  const byName = new Map(rulebook.drivers.map((driver) => [normalizeValue(driver.name), driver]));
  const mapped: MappedDriver[] = [];
  const known = new Set<string>();

  for (const [name, mapping] of Object.entries(drivers)) {
    const driver = byName.get(normalizeValue(name));
    if (!driver) throw invalidInput(`connector.json maps the driver "${name}", which Grula doesn't have. Its drivers are: ${rulebook.drivers.map((known) => known.name).join(', ')}.`);
    known.add(driver.id);
    if (!('leaveOut' in mapping)) mapped.push({ driverId: driver.id, name: driver.name, mapping });
  }

  const unmapped = rulebook.drivers.filter(({ id }) => rulebook.usedDriverIds.has(id) && !known.has(id)).map((driver) => `"${driver.name}"`);

  if (unmapped.length > 0) {
    throw invalidInput(
      `Prices in Grula depend on ${unmapped.join(', ')}, which connector.json doesn't map. Say where the value comes from, or set {"leaveOut": true} if rules with it should never apply to copied prices.`,
    );
  }

  return mapped;
}

class ValueMatcher {
  readonly unmatched = new Map<string, UnmatchedValue>();
  readonly #rulebook: Rulebook;
  readonly #drivers: MappedDriver[];

  constructor(rulebook: Rulebook, drivers: MappedDriver[]) {
    this.#rulebook = rulebook;
    this.#drivers = drivers;
  }

  match(source: 'customer' | 'product', record: ErpRecord): DriverValue[] {
    return this.#drivers.flatMap(({ driverId, name, mapping }) => {
      const field = (mapping as Record<string, string | undefined>)[source];
      const value = field === undefined ? undefined : record.fields[field]?.trim();
      if (!value) return [];
      const match = this.#rulebook.findValue(driverId, value);
      if (match) return [match];

      const key = `${driverId}|${normalizeValue(value)}`;
      const unmatched = this.unmatched.get(key) ?? { driver: name, driverId, value, name: record.name, source, codes: [] };
      unmatched.codes.push(record.code);
      if (unmatched.codes.length > 1) unmatched.name = unmatched.value;
      this.unmatched.set(key, unmatched);
      return [];
    });
  }

  matchFixed(): DriverValue[] {
    return this.#drivers.flatMap(({ driverId, name, mapping }) => {
      if (!('value' in mapping)) return [];
      const match = this.#rulebook.findValue(driverId, mapping.value);
      if (!match) throw invalidInput(`connector.json sets "${name}" to "${mapping.value}", but Grula has no such value for this driver.`);
      return [match];
    });
  }
}

/** Splits a refused request until only the prices that can't be calculated are refused. */
async function fetchPrices(client: GrulaClient, requests: PriceLookup[]): Promise<(LookedUpPrice | HttpError | null)[]> {
  try {
    return await client.lookUpPrices(requests);
  } catch (error) {
    if (!(error instanceof HttpError) || !refusedStatuses.includes(error.status)) throw error;
    if (requests.length === 1) return [error];
    const middle = Math.ceil(requests.length / 2);
    return [...(await fetchPrices(client, requests.slice(0, middle))), ...(await fetchPrices(client, requests.slice(middle)))];
  }
}

async function lookUp(client: GrulaClient, requests: PriceLookup[], pricingVersion: number): Promise<Answer[]> {
  const prices = await fetchPrices(client, requests);
  const versions = prices.map((price) => (price === null || price instanceof HttpError ? pricingVersion : price.pricingVersion));
  if (versions.some((version) => version > pricingVersion)) throw new PricingChangedMeanwhile();

  const outdated = [...versions.keys()].filter((index) => (versions[index] as number) < pricingVersion);

  if (outdated.length > 0) {
    const bypass = { name: cacheBypassName, value: String(pricingVersion) };
    const requestsAgain = outdated.map((index) => requests[index] as PriceLookup).map((request) => ({ ...request, priceDrivers: [...request.priceDrivers, bypass] }));
    const fresh = await fetchPrices(client, requestsAgain);
    outdated.forEach((index, position) => (prices[index] = fresh[position] ?? null));
  }

  return prices.map((price) => {
    if (price instanceof HttpError) return { reason: `Grula can't calculate the price (${price.reason})`, error: price };
    if (!price?.amount) return { reason: 'Grula has no price' };
    return price.amount.amount > 0 ? { price: price.amount.amount } : { reason: 'the price in Grula is 0' };
  });
}

function findRefusal(tiers: { minQuantity: number; answer: Answer }[]): Answer {
  const refused = tiers.find(({ answer }) => 'reason' in answer) ?? (tiers[0] as { minQuantity: number; answer: Answer });
  if (!('reason' in refused.answer) || refused.minQuantity === 0) return refused.answer;
  return { reason: `for ${refused.minQuantity} or more, ${refused.answer.reason}` };
}

function findMissing(priceList: string, product: string, periods: { from: Day; base: Answer }[]): MissingPrice[] {
  const missing: MissingPrice[] = [];

  periods.forEach(({ from, base }, index) => {
    if (!('reason' in base)) return;
    const next = periods[index + 1];
    const to = next ? addDays(next.from, -1) : null;
    const last = missing.at(-1);
    if (last && last.to === addDays(from, -1) && last.reason === base.reason) last.to = to;
    else missing.push({ priceList, product, from, to, reason: base.reason });
  });

  return missing;
}

export async function findUnmatched({ client, drivers, customers, products, today }: Omit<PriceCopyRequest, 'timeZone' | 'sleep'>): Promise<UnmatchedValue[]> {
  const rulebook = new Rulebook(await readRules(client), today);
  const matcher = new ValueMatcher(rulebook, mapDrivers(rulebook, drivers));
  matcher.matchFixed();
  customers.forEach((customer) => matcher.match('customer', customer));
  products.forEach((product) => matcher.match('product', product));
  return [...matcher.unmatched.values()];
}

async function planOnce({ client, drivers, customers, products, today, timeZone, sleep }: PriceCopyRequest): Promise<PriceCopy> {
  const pricingVersion = await client.getPricingVersion();
  const rulebook = new Rulebook(await readRules(client), today);
  const matcher = new ValueMatcher(rulebook, mapDrivers(rulebook, drivers));
  const lastDay = addDays(today, daysAhead);
  const fixedValues = matcher.matchFixed();
  const groups = new Map<string, PriceGroup & { values: DriverValue[] }>();

  for (const customer of customers) {
    const values = rulebook.keepUsed(matcher.match('customer', customer));
    const priceList = nameOfPriceList(customer.currency, values);
    const group = groups.get(priceList);
    if (group && JSON.stringify(group.values) !== JSON.stringify(values)) {
      throw stopped(`By chance, two Price Groups would both get the price list "${priceList}". Nothing was changed in the ERP. Please tell Grula.`);
    }
    if (group) group.customers.push(customer);
    else groups.set(priceList, { priceList, currency: customer.currency, customers: [customer], rowsByProduct: new Map(), values });
  }

  const productsByValues = Map.groupBy(products, (product) => JSON.stringify(rulebook.keepUsed(matcher.match('product', product))));
  const lookups = new Map<string, Lookup>();
  const plans = [...groups.values()].flatMap((group) =>
    [...productsByValues].map(([productValues, sameProducts]) => {
      const values = [...new Set([...group.values, ...(JSON.parse(productValues) as DriverValue[]), ...fixedValues])].sort();
      const lookupValues = new Set(values);
      const days = values.length === 0 ? [today] : [today, ...rulebook.findChangeDays(lookupValues, group.currency, today, lastDay, timeZone)];
      const quantities = [1, ...rulebook.findBreakQuantities(lookupValues, group.currency)];
      const periods = days.map((day) => ({
        from: day,
        tiers: quantities.map((quantity) => {
          const lookup = { values, currency: group.currency, day, quantity };
          const key = toLookupKey(lookup);
          if (values.length > 0) lookups.set(key, lookup);
          return { minQuantity: quantity === 1 ? 0 : quantity, key };
        }),
      }));
      return { group, products: sameProducts, periods };
    }),
  );

  const answers = new Map<string, Answer>();
  const noons = new Map([...new Set([...lookups.values()].map(({ day }) => day))].map((day) => [day, noonOf(day, timeZone).toISOString()]));

  const answerAll = (batches: [string, Lookup][][]): Promise<unknown> =>
    mapConcurrently(batches, parallelLookups, async (batch) => {
      const results = await lookUp(
        client,
        batch.map(([, { values, currency, day, quantity }]) => ({
          priceDrivers: rulebook.toPriceDrivers(values),
          currencyThreeLetterCode: currency,
          pricingDate: noons.get(day) as string,
          quantity,
        })),
        pricingVersion,
      );
      batch.forEach(([key], index) => answers.set(key, results[index] as Answer));
    });
  const findErrors = (): HttpError[] => [...answers.values()].flatMap((answer) => ('error' in answer && answer.error ? [answer.error] : []));

  await answerAll(chunk([...lookups], pricesPerLookup));

  if (findErrors().length > 0) {
    await sleep(refusedPriceRetryMilliseconds);
    await answerAll([...lookups].filter(([key]) => 'error' in (answers.get(key) as Answer)).map((lookup) => [lookup]));
    const errors = findErrors();
    if (errors[0] && errors.length === lookups.size) throw errors[0];
  }

  if ((await client.getPricingVersion()) !== pricingVersion) throw new PricingChangedMeanwhile();

  const missing: MissingPrice[] = [];

  for (const { group, products: sameProducts, periods } of plans) {
    const answered = periods.map(({ from, tiers }) => ({
      from,
      tiers: tiers.map(({ minQuantity, key }) => ({ minQuantity, answer: answers.get(key) ?? { reason: 'no driver value matches Grula' } })),
    }));
    const rows = toRows(
      answered.map(({ from, tiers }): PricePeriod => ({
        from,
        prices: tiers.flatMap(({ minQuantity, answer }) => ('price' in answer ? [{ minQuantity, price: answer.price }] : [])),
      })),
    );

    for (const product of sameProducts) {
      if (rows.length > 0) group.rowsByProduct.set(product.id, rows);
      missing.push(...findMissing(group.priceList, product.code, answered.map(({ from, tiers }) => ({ from, base: findRefusal(tiers) }))));
    }
  }

  return {
    pricingVersion,
    today,
    groups: [...groups.values()].sort((first, second) => first.priceList.localeCompare(second.priceList)),
    unmatched: [...matcher.unmatched.values()],
    missing,
    lookups: lookups.size,
  };
}

export async function planPriceCopy(request: PriceCopyRequest): Promise<PriceCopy> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await planOnce(request);
    } catch (error) {
      if (!(error instanceof PricingChangedMeanwhile)) throw error;
      if (attempt === maxPlanAttempts) throw stopped('Prices in Grula kept changing while they were being read. Nothing was changed in the ERP. Try again later.');
    }
  }
}
