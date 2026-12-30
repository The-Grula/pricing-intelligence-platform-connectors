import { mapConcurrently } from '../concurrency.ts';
import { addDays, type Day, dayOf, firstDayPricedAfter } from '../days.ts';
import { invalidInput } from '../errors.ts';
import type { CustomerDeal, Driver, DriverItem, GrulaClient, NamedRuleDriver, PriceAdjustment, PriceList, PriceLookup } from './client.ts';

/** One driver value, the same for all driver items that Grula treats as equal. */
export type DriverValue = string;

interface Rule {
  valuesByDriver: Map<string, Set<DriverValue>>;
  changes: { at: Date; currency?: string }[];
}

interface Deal extends Rule {
  currency: string;
  quantities: number[];
}

export interface GrulaRules {
  drivers: Driver[];
  driverItems: DriverItem[];
  ruleDrivers: NamedRuleDriver[];
  priceLists: PriceList[];
  adjustments: PriceAdjustment[];
  deals: CustomerDeal[];
}

const parallelRequests = 4;

export async function readRules(client: GrulaClient): Promise<GrulaRules> {
  const [drivers, priceListDrivers, priceLists, categories, deals] = await Promise.all([
    client.getDrivers(),
    client.getPriceListDrivers(),
    client.getPriceLists(),
    client.getAdjustmentCategories(),
    client.getCustomerDeals(),
  ]);
  const driverItems = await mapConcurrently(drivers, parallelRequests, ({ id }) => client.getDriverItems(id));
  const adjustmentDrivers = await mapConcurrently(categories, parallelRequests, ({ id }) => client.getAdjustmentDrivers(id));
  const adjustments = await mapConcurrently(categories, parallelRequests, ({ id }) => client.getAdjustments(id));

  return {
    drivers,
    driverItems: driverItems.flat(),
    ruleDrivers: [...priceListDrivers, ...adjustmentDrivers.flat()],
    priceLists,
    adjustments: adjustments.flat(),
    deals,
  };
}

function toInstants(...moments: (string | null)[]): Date[] {
  return moments.filter((moment) => moment !== null).map((moment) => new Date(/(Z|[+-]\d\d:\d\d)$/.test(moment) ? moment : `${moment}Z`));
}

export function normalizeValue(value: string): string {
  return value.trimEnd().toLowerCase();
}

function toDriverValue(driverId: string, value: string): DriverValue {
  return `${driverId}|${normalizeValue(value)}`;
}

function appliesTo(rule: Rule, values: ReadonlySet<DriverValue>): boolean {
  return [...rule.valuesByDriver.values()].every((accepted) => [...accepted].some((value) => values.has(value)));
}

class RuleIndex<T extends Rule> {
  readonly #byValue = new Map<DriverValue, Set<T>>();
  readonly #withoutDrivers: T[];

  constructor(rules: T[]) {
    const usage = new Map<DriverValue, number>();
    const countUsage = (values: Set<DriverValue>): number => [...values].reduce((sum, value) => sum + (usage.get(value) ?? 0), 0);

    for (const value of rules.flatMap(({ valuesByDriver }) => [...valuesByDriver.values()].flatMap((values) => [...values]))) {
      usage.set(value, (usage.get(value) ?? 0) + 1);
    }

    for (const rule of rules) {
      const [rarest] = [...rule.valuesByDriver.values()].sort((first, second) => countUsage(first) - countUsage(second));

      for (const value of rarest ?? []) {
        this.#byValue.set(value, (this.#byValue.get(value) ?? new Set()).add(rule));
      }
    }

    this.#withoutDrivers = rules.filter(({ valuesByDriver }) => valuesByDriver.size === 0);
  }

  findApplying(values: ReadonlySet<DriverValue>): T[] {
    const candidates = new Set([...values].flatMap((value) => [...(this.#byValue.get(value) ?? [])]));
    return [...this.#withoutDrivers, ...[...candidates].filter((rule) => appliesTo(rule, values))];
  }
}

export class Rulebook {
  readonly drivers: Driver[];
  readonly #usedValues: Set<DriverValue>;
  readonly #itemsByValue = new Map<DriverValue, DriverItem>();
  readonly #namesByDriver: Map<string, string[]>;
  readonly #changingRules: RuleIndex<Rule>;
  readonly #deals: RuleIndex<Deal>;

  constructor(rules: GrulaRules, today: Day) {
    this.drivers = rules.drivers;
    const valuesByItem = new Map(rules.driverItems.map((item) => [item.id, { driverId: item.driverId, value: toDriverValue(item.driverId, item.value) }]));

    for (const item of rules.driverItems) {
      this.#itemsByValue.set(toDriverValue(item.driverId, item.value), item);
    }

    const readValues = (driverItems: { driverItemId: string }[]): Rule['valuesByDriver'] => {
      const valuesByDriver: Rule['valuesByDriver'] = new Map();

      for (const { driverItemId } of driverItems) {
        const item = valuesByItem.get(driverItemId);
        if (item) valuesByDriver.set(item.driverId, (valuesByDriver.get(item.driverId) ?? new Set()).add(item.value));
      }

      return valuesByDriver;
    };

    const priceRules: Rule[] = [
      ...rules.priceLists.map(({ pricingPolicyDriverItems, prices }) => ({
        valuesByDriver: readValues(pricingPolicyDriverItems),
        changes: prices.flatMap((price) => toInstants(price.validFrom, price.validTo).map((at) => ({ at }))),
      })),
      ...rules.adjustments.map(({ driverItems, prices }) => ({
        valuesByDriver: readValues(driverItems),
        changes: prices.flatMap((price) => toInstants(price.validFrom, price.validTo).map((at) => ({ at }))),
      })),
    ];
    const deals: Deal[] = rules.deals
      .filter(({ validTo }) => validTo.slice(0, 10) >= today)
      .map((deal) => ({
        valuesByDriver: readValues(deal.driverItems),
        currency: deal.currencyThreeLetterCode,
        quantities: deal.quantityBreaks.map(({ fromQuantity }) => fromQuantity),
        changes: toInstants(deal.validFrom.slice(0, 10), addDays(deal.validTo.slice(0, 10), 1)).map((at) => ({ at, currency: deal.currencyThreeLetterCode })),
      }));
    const allRules = [...priceRules, ...deals];

    this.#usedValues = new Set(allRules.flatMap(({ valuesByDriver }) => [...valuesByDriver.values()].flatMap((values) => [...values])));
    this.#namesByDriver = collectNames(rules);
    this.#deals = new RuleIndex(deals);
    this.#changingRules = new RuleIndex(allRules.filter(({ changes }) => changes.some(({ at }) => at >= new Date(today))));
  }

  get usedDriverIds(): Set<string> {
    return new Set([...this.#usedValues].map((value) => value.slice(0, value.indexOf('|'))));
  }

  findValue(driverId: string, value: string): DriverValue | undefined {
    const driverValue = toDriverValue(driverId, value);
    return this.#itemsByValue.has(driverValue) ? driverValue : undefined;
  }

  keepUsed(values: DriverValue[]): DriverValue[] {
    return values.filter((value) => this.#usedValues.has(value)).sort();
  }

  findChangeDays(values: ReadonlySet<DriverValue>, currency: string, today: Day, lastDay: Day, timeZone: string): Day[] {
    const days = this.#changingRules
      .findApplying(values)
      .flatMap(({ changes }) => changes)
      .filter((change) => change.currency === undefined || change.currency === currency)
      .filter(({ at }) => dayOf(at, timeZone) >= today && dayOf(at, timeZone) <= lastDay)
      .map(({ at }) => firstDayPricedAfter(at, timeZone))
      .filter((day) => day > today && day <= lastDay);
    return [...new Set(days)].sort();
  }

  findBreakQuantities(values: ReadonlySet<DriverValue>, currency: string): number[] {
    const quantities = this.#deals
      .findApplying(values)
      .filter((deal) => deal.currency === currency)
      .flatMap((deal) => deal.quantities)
      .filter((quantity) => quantity > 1);
    return [...new Set(quantities)].sort((first, second) => first - second);
  }

  toPriceDrivers(values: DriverValue[]): PriceLookup['priceDrivers'] {
    return values.flatMap((driverValue) => {
      const { driverId, value } = this.#itemsByValue.get(driverValue) as DriverItem;
      return (this.#namesByDriver.get(driverId) ?? []).map((name) => ({ name, value }));
    });
  }
}

export function findDriver(drivers: Driver[], name: string): Driver {
  const driver = drivers.find((candidate) => normalizeValue(candidate.name) === normalizeValue(name));
  if (!driver) throw invalidInput(`connector.json maps the driver "${name}", which Grula doesn't have. Its drivers are: ${drivers.map((known) => known.name).join(', ')}.`);
  return driver;
}

/** A Price List or an adjustment can call a driver by another name, and only answers to that one. */
export async function readDriverNames(client: GrulaClient, driverNames: string[]): Promise<Map<string, string[]>> {
  const [drivers, priceListDrivers, categories] = await Promise.all([client.getDrivers(), client.getPriceListDrivers(), client.getAdjustmentCategories()]);
  const adjustmentDrivers = await mapConcurrently(categories, parallelRequests, ({ id }) => client.getAdjustmentDrivers(id));
  const namesByDriver = collectNames({ drivers, ruleDrivers: [...priceListDrivers, ...adjustmentDrivers.flat()] });
  return new Map(driverNames.map((name) => [name, namesByDriver.get(findDriver(drivers, name).id) as string[]]));
}

function collectNames({ drivers, ruleDrivers }: Pick<GrulaRules, 'drivers' | 'ruleDrivers'>): Map<string, string[]> {
  const owners = new Map<string, string>();
  const namesByDriver = new Map<string, string[]>();
  const driverNames = new Map(drivers.map(({ id, name }) => [id, name]));
  const named = [...ruleDrivers, ...drivers.filter(({ id }) => !ruleDrivers.some(({ driverId }) => driverId === id)).map(({ id, name }) => ({ driverId: id, name }))];

  for (const { driverId, name } of named) {
    const key = normalizeValue(name);
    const owner = owners.get(key);

    if (owner === undefined) {
      owners.set(key, driverId);
      namesByDriver.set(driverId, [...(namesByDriver.get(driverId) ?? []), name]);
    } else if (owner !== driverId) {
      throw invalidInput(
        `Grula uses the name "${name}" for two drivers, "${driverNames.get(owner)}" and "${driverNames.get(driverId)}". Rename one of them, because a lookup can't tell them apart.`,
      );
    }
  }

  return namesByDriver;
}
