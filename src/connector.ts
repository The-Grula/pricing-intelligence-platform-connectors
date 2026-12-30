import { createHash } from 'node:crypto';
import { chunk } from './concurrency.ts';
import { type Config, isEncrypted, readConfig, readSecret } from './config.ts';
import { addDays, dayOf, subtractMonths, type Day } from './days.ts';
import { invalidInput, stopped } from './errors.ts';
import type { CompetingPrice, CopiedPriceList, Erp, ErpCustomer, ErpProduct, ErpSales, PriceChange, PriceRow, SalesDocument, SalesPeriod, StoredPriceRow } from './erps/erp.ts';
import { createErp } from './erps/create-erp.ts';
import { GrulaClient } from './grula/client.ts';
import { findUnmatched, type MissingPrice, planPriceCopy, type PriceCopy, type PriceGroup, type UnmatchedValue } from './price-copy.ts';
import type { Runtime } from './runtime.ts';
import { getSalesFields, readSalesDrivers, sendDocuments, type StepReport } from './sales.ts';
import { StateFile } from './state.ts';
import { coversDay, planChange, toPriceOfDay } from './timeline.ts';

const maxDisappearingShare = 0.05;
const itemsPerCreation = 100;
/** Grula deletes older sales lines. */
const keptMonths = 13;
/** Covers clocks that differ, and changes that the ERP was still saving during the last run. */
const overlapMilliseconds = 3_600_000;

export interface PriceListReport {
  name: string;
  currency: string;
  customers: string[];
  pricedProducts: number;
  changedProducts: number;
  disappearing: string[];
  disappearingShare: number;
  isNew: boolean;
}

export interface LeftOut {
  code: string;
  reason: string;
}

export interface CopyReport {
  erp: string;
  day: string;
  pricingVersion: number;
  lookups: number;
  priceLists: PriceListReport[];
  retiredPriceLists: string[];
  movedCustomers: string[];
  takenBackCustomers: string[];
  notSwitchedCustomers: string[];
  unmatched: UnmatchedValue[];
  missing: MissingPrice[];
  leftOutCustomers: LeftOut[];
  leftOutProducts: LeftOut[];
  notCopied: LeftOut[];
  competing: { customer: string; product: string; description: string }[];
}

interface PlannedList {
  group: PriceGroup;
  existing: CopiedPriceList | undefined;
  changes: PriceChange[];
  report: PriceListReport;
}

interface Records {
  customers: ErpCustomer[];
  products: ErpProduct[];
  takenBack: { id: string; code: string }[];
  leftOutCustomers: LeftOut[];
  leftOutProducts: LeftOut[];
}

interface Plan {
  copy: PriceCopy;
  customers: ErpCustomer[];
  existing: CopiedPriceList[];
  lists: PlannedList[];
  takenBack: { id: string; code: string }[];
  report: CopyReport;
}

export interface CustomerSelection {
  codes: string[];
  all: boolean;
}

export interface SalesReport {
  orders: StepReport;
  invoices: StepReport;
}

export interface SwitchPlan {
  switchable: ErpCustomer[];
  refused: LeftOut[];
}

export class Connector {
  readonly config: Config;
  readonly erp: Erp;
  readonly #client: GrulaClient;
  readonly #runtime: Runtime;
  readonly #states: StateFile;

  constructor(folder: string, runtime: Runtime) {
    this.config = readConfig(folder, runtime.now());
    this.erp = createErp(this.config, runtime);
    this.#runtime = runtime;
    this.#client = new GrulaClient(runtime, this.config.grula.url, readSecret(runtime.env, 'GRULA_TOKEN'), this.config.grula.environmentId);
    this.#states = new StateFile(folder, this.erp.identity);
  }

  /** A session that can't be closed ends by itself. */
  async close(): Promise<void> {
    await this.erp.close?.().catch(() => undefined);
  }

  async findWarnings(): Promise<string[]> {
    const warnings = await this.erp.findWarnings();
    const { url } = this.config.erp;
    return url !== undefined && !isEncrypted(url) ? [`${url} is not encrypted, so others on the network can read the password or key.`, ...warnings] : warnings;
  }

  async isCopyNeeded(): Promise<boolean> {
    const { lastCopy } = this.#states.state;
    return (
      lastCopy === undefined ||
      lastCopy.config !== this.#hashConfig() ||
      lastCopy.day !== this.#today() ||
      lastCopy.pricingVersion !== (await this.#client.getPricingVersion())
    );
  }

  async preview(): Promise<CopyReport> {
    return (await this.#plan()).report;
  }

  async copy(acceptMissing: boolean): Promise<CopyReport> {
    return (await this.#copy(acceptMissing)).report;
  }

  async switchOver(selection: CustomerSelection, isConfirmed: boolean): Promise<SwitchPlan> {
    const plan = isConfirmed ? await this.#copy(false) : await this.#plan();
    const { customers, report } = plan;
    const takenBack = new Set(plan.takenBack.map(({ id }) => id));
    const candidates = this.#select(customers, selection).filter(({ id }) => !this.#states.state.customers[id] || takenBack.has(id));
    const refusals = new Map<string, string>();

    for (const { source, driver, value, codes } of report.unmatched) {
      if (source === 'customer') codes.forEach((code) => refusals.set(code, `Grula has no ${driver} "${value}"`));
    }

    for (const { customer, product, description } of report.competing) {
      refusals.set(customer, `${product} has a Competing Price: ${description}`);
    }

    for (const { name, customers: codes, pricedProducts } of report.priceLists) {
      if (pricedProducts === 0) codes.forEach((code) => refusals.set(code, `Grula has no prices for ${name}`));
    }

    const switchable = candidates.filter(({ code }) => !refusals.has(code));

    if (isConfirmed) {
      const listIds = new Map((await this.erp.readCopiedPriceLists()).map(({ id, name }) => [name, id]));

      for (const { group } of plan.lists) {
        for (const customer of group.customers.filter((candidate) => switchable.includes(candidate))) {
          await this.#changeCustomerPrices(customer, group);
          await this.#assign(customer, listIds.get(group.priceList) as string);
        }
      }
    }

    return { switchable, refused: candidates.flatMap(({ code }) => (refusals.has(code) ? [{ code, reason: refusals.get(code) as string }] : [])) };
  }

  async handBack(selection: CustomerSelection, isConfirmed: boolean): Promise<{ handedBack: string[]; takenBack: string[] }> {
    const { state } = this.#states;
    const customers = await this.erp.readCustomers([], Object.keys(state.customers));
    const selected = this.#select(customers, selection);
    const handedBack: string[] = [];
    const takenBack: string[] = [];

    for (const customer of selected) {
      const { id, code, priceList } = customer;
      const switched = state.customers[id];
      if (!switched) continue;
      const isOurs = priceList !== null && switched.assignedPriceLists.includes(priceList);
      (isOurs ? handedBack : takenBack).push(code);
      if (!isConfirmed) continue;
      await this.#changeCustomerPrices(customer);
      if (isOurs) await this.erp.assignPriceList(id, switched.previousPriceList);
      delete state.customers[id];
      this.#states.save();
    }

    return { handedBack, takenBack };
  }

  async createValues(isConfirmed: boolean): Promise<UnmatchedValue[]> {
    const unmatched = await this.#findUnmatched(await this.#readRecords());

    if (isConfirmed) {
      for (const part of chunk(unmatched, itemsPerCreation)) {
        await this.#client.createDriverItems(part.map(({ driverId, name, value }) => ({ driverId, name, value })));
      }
    }

    return unmatched;
  }

  async check(): Promise<{ customers: number; products: number; unmatched: number }> {
    await this.#stopOnProblems();
    const records = await this.#readRecords();
    const { customers, products } = records;
    const unmatched = await this.#findUnmatched(records);
    await this.#writeAndRemoveOnePrice(products[0] as ErpProduct, (customers[0] as ErpCustomer).currency);
    return { customers: customers.length, products: products.length, unmatched: unmatched.length };
  }

  /** Sends what changed since the last time. Sending a line again changes nothing in Grula. */
  async sendSales(from?: Day): Promise<SalesReport> {
    const { sales } = this.erp;
    if (!sales) throw invalidInput(`The connector can't read orders and invoices of ${this.erp.name}.`);
    const today = this.#today();
    const oldestDay = subtractMonths(today, keptMonths);
    if (from !== undefined && (from < oldestDay || from > today)) throw invalidInput(`--from needs a day from ${oldestDay} to ${today}.`);

    const sentUntil = this.#runtime.now().toISOString();
    const { state } = this.#states;
    const { sales: before } = state;
    const drivers = await readSalesDrivers(this.#client, this.config);
    const driversHash = hash(drivers);
    const firstDay = [before?.firstDay ?? today, from ?? today].sort()[0] as Day;
    const isUpdate = before !== undefined && from === undefined && before.drivers === driversHash;
    const period: SalesPeriod = {
      from: firstDay < oldestDay ? oldestDay : firstDay,
      ...(isUpdate && { changedSince: new Date(Date.parse(before.sentUntil) - overlapMilliseconds) }),
    };
    const fields = getSalesFields(drivers);
    const openOrders = new Set(before?.openOrders);

    async function* readOrders(): AsyncGenerator<SalesDocument[]> {
      for await (const page of (sales as ErpSales).readOrders(period, fields)) {
        for (const { number, lines } of page) if (lines.length > 0) openOrders.add(number);
        yield page;
      }

      const deleted = (await sales?.findDeletedOrders?.([...openOrders])) ?? [];
      for (const { number } of deleted) openOrders.delete(number);
      yield deleted.filter(({ isInvoiced }) => !isInvoiced).map(({ number }) => ({ number, day: today, currency: '', lines: [] }));
    }

    const orders = await sendDocuments(this.#client, 'ErpOrder', drivers, readOrders());
    const invoices = await sendDocuments(this.#client, 'Invoice', drivers, sales.readInvoices(period, fields));
    state.sales = { firstDay: period.from, sentUntil, drivers: driversHash, ...(sales.findDeletedOrders && { openOrders: [...openOrders] }) };
    this.#states.save();
    return { orders, invoices };
  }

  #findUnmatched({ customers, products }: Records): Promise<UnmatchedValue[]> {
    return findUnmatched({ client: this.#client, drivers: this.config.drivers, customers, products, today: this.#today() });
  }

  async #writeAndRemoveOnePrice(product: ErpProduct, currency: string): Promise<void> {
    const today = this.#today();
    const name = `Grula ${currency} 00000000`;
    const left = (await this.erp.readCopiedPriceLists()).find((list) => list.name === name);
    const id = left?.id ?? (await this.erp.createPriceList(name, currency));

    try {
      const rows = [
        { minQuantity: 0, from: today, to: addDays(today, 30), price: 12.34 },
        { minQuantity: 0, from: addDays(today, 31), to: null, price: 13 },
        { minQuantity: 10, from: today, to: null, price: 11.1 },
      ];
      const group = { priceList: name, currency, customers: [], rowsByProduct: new Map([[product.id, rows]]) };
      const changes = this.#planChanges(group, await this.erp.readPrices(id), today);
      await this.#writePrices(new Map([[id, { name, changes }]]));
    } finally {
      await this.erp.retirePriceList(id);
    }
  }

  async #copy(acceptMissing: boolean): Promise<Plan> {
    const plan = await this.#plan();
    const blocked = plan.lists.filter(({ report }) => report.disappearingShare > maxDisappearingShare);

    if (blocked.length > 0 && !acceptMissing) {
      const details = blocked.map(({ report }) => `${report.name}: ${report.disappearing.length} products, such as ${report.disappearing.slice(0, 3).join(', ')}`);
      throw stopped(
        `Nothing was changed. More than 5% of the prices would disappear from ${blocked.length} price list(s), because Grula has no price for them or the products are no longer chosen.\n${details.join('\n')}\nIf that is right, run "copy --accept-missing" once.`,
      );
    }

    await this.#forget(plan.takenBack);
    const listIds = new Map<string, string>();

    const changesByList = new Map<string, { name: string; changes: PriceChange[] }>();

    for (const { group, existing, changes } of plan.lists) {
      if (!existing && group.rowsByProduct.size === 0 && !group.customers.some(({ id }) => this.#states.state.customers[id])) continue;
      const id = existing?.id ?? (await this.erp.createPriceList(group.priceList, group.currency));
      listIds.set(group.priceList, id);
      const needed = existing ? changes : this.#planChanges(group, await this.erp.readPrices(id), plan.copy.today);
      if (needed.length > 0) changesByList.set(id, { name: group.priceList, changes: needed });
    }

    await this.#writePrices(changesByList);
    await this.#moveCustomers(plan, listIds);
    await this.#retireLists(plan);
    this.#states.state.lastCopy = { pricingVersion: plan.copy.pricingVersion, day: plan.copy.today, config: this.#hashConfig() };
    this.#states.save();
    return plan;
  }

  async #forget(takenBack: { id: string }[]): Promise<void> {
    if (takenBack.length === 0) return;

    for (const customer of await this.erp.readCustomers([], takenBack.map(({ id }) => id))) {
      await this.#changeCustomerPrices(customer);
    }

    for (const { id } of takenBack) delete this.#states.state.customers[id];
    this.#states.save();
  }

  async #writePrices(changesByList: Map<string, { name: string; changes: PriceChange[] }>): Promise<void> {
    if (changesByList.size === 0) return;
    await this.erp.changePrices(new Map([...changesByList].map(([id, { changes }]) => [id, changes])));
    for (const [id, { name, changes }] of changesByList) this.#stopIfDifferent(name, changes, await this.erp.readPrices(id));
  }

  #stopIfDifferent(name: string, changes: PriceChange[], stored: Map<string, StoredPriceRow[]>): void {
    const toText = (rows: PriceRow[]): string =>
      JSON.stringify(rows.map(({ minQuantity, from, to, price }) => [minQuantity, from, to, Number(price.toFixed(6))]).sort());
    const different = changes.find(({ productId, rows }) => toText(stored.get(productId) ?? []) !== toText(rows));

    if (different) {
      throw stopped(
        `${this.erp.name} didn't keep the prices of ${name} as they were written, first for product ${different.productId}.\nWritten: ${toText(different.rows)}\nStored:  ${toText(stored.get(different.productId) ?? [])}`,
      );
    }
  }

  async #moveCustomers({ lists, report }: Plan, listIds: Map<string, string>): Promise<void> {
    const { customers } = this.#states.state;

    for (const { group } of lists) {
      const target = listIds.get(group.priceList) as string;

      for (const customer of group.customers) {
        if (!customers[customer.id]) continue;
        await this.#changeCustomerPrices(customer, group);

        if (customer.priceList !== target) {
          await this.#assign(customer, target);
          report.movedCustomers.push(customer.code);
        }
      }
    }
  }

  async #changeCustomerPrices(customer: ErpCustomer, group?: PriceGroup): Promise<void> {
    const { customerPrices } = this.erp;
    if (!customerPrices) return;
    const { state } = this.#states;
    const switched = state.customers[customer.id] ?? { code: customer.code, previousPriceList: customer.priceList, assignedPriceLists: [] };
    const written = switched.pricedProducts ?? [];
    const wanted = new Map([...(group?.rowsByProduct ?? [])].filter(([, rows]) => rows.some(({ minQuantity }) => minQuantity > 0)));
    if (written.length === 0 && wanted.size === 0) return;

    const stored = await customerPrices.read(customer.id);
    const pricedProducts = [...wanted.keys()].filter((id) => written.includes(id) || !stored.has(id));
    const productIds = [...new Set([...written, ...pricedProducts])];
    const changes = productIds.flatMap((id) => planChange(id, stored.get(id) ?? [], wanted.get(id) ?? [], this.#today(), false) ?? []);

    state.customers[customer.id] = { ...switched, pricedProducts: productIds };
    this.#states.save();

    if (changes.length > 0) {
      await customerPrices.change(customer, changes);
      this.#stopIfDifferent(`customer ${customer.code}`, changes, await customerPrices.read(customer.id));
    }

    state.customers[customer.id] = { ...switched, pricedProducts };
    this.#states.save();
  }

  async #assign(customer: ErpCustomer, priceListId: string): Promise<void> {
    const { state } = this.#states;
    const switched = state.customers[customer.id] ?? { code: customer.code, previousPriceList: customer.priceList, assignedPriceLists: [] };
    state.customers[customer.id] = { ...switched, assignedPriceLists: [...switched.assignedPriceLists, priceListId] };
    this.#states.save();
    await this.erp.assignPriceList(customer.id, priceListId);
    state.customers[customer.id] = { ...switched, assignedPriceLists: [priceListId] };
    this.#states.save();
  }

  async #retireLists({ existing, lists, report }: Plan): Promise<void> {
    const wanted = new Set(lists.map(({ group }) => group.priceList));

    for (const { id, name } of existing.filter((list) => !wanted.has(list.name))) {
      if (await this.erp.isPriceListInUse(id)) continue;
      await this.erp.retirePriceList(id);
      report.retiredPriceLists.push(name);
    }
  }

  async #stopOnProblems(): Promise<void> {
    const problems = await this.erp.findProblems();
    if (problems.length > 0) throw invalidInput(problems.join('\n'));
  }

  async #readRecords(): Promise<Records> {
    const fieldsOf = (source: 'customer' | 'product'): string[] =>
      Object.values(this.config.drivers).flatMap((mapping) => (mapping as Record<string, string | undefined>)[source] ?? []);
    const [readCustomers, readProducts] = await Promise.all([this.#readCustomers(fieldsOf('customer')), this.erp.readProducts(fieldsOf('product'))]);
    const customers = readCustomers.customers.filter(({ problem }) => !problem);
    const products = readProducts.filter(({ problem }) => !problem);
    if (customers.length === 0) throw invalidInput(`${this.erp.name} returned no usable customers. Check the filter and what the user may see.`);
    if (products.length === 0) throw invalidInput(`${this.erp.name} returned no usable products. Check the filter and what the user may see.`);

    return {
      customers,
      products,
      leftOutCustomers: readCustomers.customers.flatMap(toLeftOut),
      leftOutProducts: readProducts.flatMap(toLeftOut),
      takenBack: readCustomers.takenBack,
    };
  }

  async #readCustomers(fields: string[]): Promise<Pick<Records, 'customers' | 'takenBack'>> {
    const { state } = this.#states;
    const selected = await this.erp.readCustomers(fields);
    const missing = Object.keys(state.customers).filter((id) => !selected.some((customer) => customer.id === id));
    const customers = missing.length === 0 ? selected : [...selected, ...(await this.erp.readCustomers(fields, missing))];
    const isTakenBack = ([id, { assignedPriceLists }]: [string, { assignedPriceLists: string[] }]): boolean =>
      !assignedPriceLists.includes(customers.find((customer) => customer.id === id)?.priceList ?? '');
    const takenBack = Object.entries(state.customers).filter(isTakenBack);
    const isLeaving = new Set(takenBack.map(([id]) => id).filter((id) => missing.includes(id)));

    return { customers: customers.filter(({ id }) => !isLeaving.has(id)), takenBack: takenBack.map(([id, { code }]) => ({ id, code })) };
  }

  async #plan(): Promise<Plan> {
    await this.#stopOnProblems();
    const { customers, products, takenBack, ...leftOut } = await this.#readRecords();
    const { drivers, timeZone } = this.config;
    const copy = await planPriceCopy({ client: this.#client, drivers, customers, products, today: this.#today(), timeZone, sleep: this.#runtime.sleep });
    const existing = await this.erp.readCopiedPriceLists();
    const productCodes = new Map(products.map(({ id, code }) => [id, code]));
    const notCopied = this.#dropUnsupported(copy, productCodes);
    const copiedPrices = new Map(copy.groups.flatMap((group) => group.customers.map(({ id }) => [id, group.rowsByProduct])));
    const competing = (await this.erp.findCompetingPrices(customers, copiedPrices)).filter(
      ({ customerId, product }) => !this.#states.state.customers[customerId]?.pricedProducts?.includes(product),
    );
    const customerCodes = new Map(customers.map(({ id, code }) => [id, code]));
    const lists: PlannedList[] = [];

    const pricesByList = new Map<string, Map<string, StoredPriceRow[]>>();
    const readPrices = async (id: string): Promise<Map<string, StoredPriceRow[]>> => {
      const prices = pricesByList.get(id) ?? (await this.erp.readPrices(id));
      pricesByList.set(id, prices);
      return prices;
    };

    for (const group of copy.groups) {
      const match = existing.find(({ name }) => name === group.priceList);
      const usedLists = group.customers.flatMap(({ id, priceList }) => (this.#states.state.customers[id] && priceList !== null ? [priceList] : []));
      const before = new Set<string>();

      for (const id of new Set([...(match ? [match.id] : []), ...usedLists.filter((used) => existing.some((list) => list.id === used))])) {
        for (const [productId, rows] of await readPrices(id)) {
          if (coversDay(rows.filter(({ isForeign }) => !isForeign), copy.today)) before.add(productId);
        }
      }

      const covered = new Set([...group.rowsByProduct].filter(([, rows]) => coversDay(rows, copy.today)).map(([id]) => id));
      const disappearing = [...before].filter((id) => !covered.has(id));
      const changes = this.#planChanges(group, match ? await readPrices(match.id) : new Map(), copy.today);
      lists.push({
        group,
        existing: match,
        changes,
        report: {
          name: group.priceList,
          currency: group.currency,
          customers: group.customers.map(({ code }) => code),
          pricedProducts: covered.size,
          changedProducts: changes.length,
          disappearing: disappearing.map((id) => productCodes.get(id) ?? `#${id}, which is no longer chosen`),
          disappearingShare: disappearing.length / Math.max(1, before.size),
          isNew: !match,
        },
      });
    }

    return {
      copy,
      customers,
      existing,
      lists,
      takenBack,
      report: {
        erp: this.erp.identity,
        day: copy.today,
        pricingVersion: copy.pricingVersion,
        lookups: copy.lookups,
        priceLists: lists.map(({ report }) => report),
        retiredPriceLists: [],
        movedCustomers: [],
        takenBackCustomers: takenBack.map(({ code }) => code),
        notSwitchedCustomers: customers.filter(({ id }) => !this.#states.state.customers[id]).map(({ code }) => code),
        unmatched: copy.unmatched,
        missing: copy.missing,
        notCopied,
        competing: competing.map(({ customerId, product, description }: CompetingPrice) => ({ customer: customerCodes.get(customerId) ?? customerId, product, description })),
        ...leftOut,
      },
    };
  }

  #planChanges(group: PriceGroup, stored: Map<string, StoredPriceRow[]>, today: string): PriceChange[] {
    const productIds = new Set([...group.rowsByProduct.keys(), ...stored.keys()]);
    const isDated = !this.erp.customerPrices;
    return [...productIds].flatMap((id) => {
      const rows = group.rowsByProduct.get(id) ?? [];
      return planChange(id, stored.get(id) ?? [], isDated ? rows : toPriceOfDay(rows, today), today, isDated && stored.size > 0) ?? [];
    });
  }

  #dropUnsupported(copy: PriceCopy, productCodes: Map<string, string>): LeftOut[] {
    return copy.groups.flatMap(({ priceList, rowsByProduct }) =>
      [...rowsByProduct].flatMap(([id, rows]) => {
        const reason = this.erp.findUnsupported(rows);
        if (!reason) return [];
        rowsByProduct.delete(id);
        return [{ code: `${productCodes.get(id)} in ${priceList}`, reason }];
      }),
    );
  }

  #select(customers: ErpCustomer[], { codes, all }: CustomerSelection): ErpCustomer[] {
    if (all) return customers;
    return codes.map((code) => {
      const matches = customers.filter((customer) => customer.code === code);
      if (matches.length !== 1) throw invalidInput(matches.length === 0 ? `There is no chosen customer "${code}".` : `${matches.length} customers have the code "${code}".`);
      return matches[0] as ErpCustomer;
    });
  }

  #today(): string {
    return dayOf(this.#runtime.now(), this.config.timeZone);
  }

  #hashConfig(): string {
    return hash({ ...this.config, sales: undefined });
  }
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function toLeftOut({ code, problem }: { code: string; problem?: string }): LeftOut[] {
  return problem ? [{ code, reason: problem }] : [];
}
