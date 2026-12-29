import type { OdooConfig } from '../../config.ts';
import { chunk } from '../../concurrency.ts';
import { type Day, dayOf, toInstant } from '../../days.ts';
import { ConnectorError, ExitCode, invalidInput } from '../../errors.ts';
import type { CompetingPrice, CopiedPriceList, Erp, ErpCustomer, ErpProduct, ErpRecord, PriceChange, PriceRow, StoredPriceRow } from '../erp.ts';
import { HttpClient, HttpError, parseJson } from '../../http.ts';
import { isCopiedPriceListName } from '../../price-copy.ts';
import type { Runtime } from '../../runtime.ts';

const recordsPerPage = 1000;
const productsPerWrite = 200;
const daysBeforeKeyWarning = 14;
/** Odoo gives customers without a price list the first one, so copied lists have to come last. */
const lastSequence = 10_000;
const attributePrefix = 'attribute:';

type Json = Record<string, unknown>;
type Domain = unknown[];

interface OdooRecord extends Json {
  id: number;
}

interface OdooPriceItem extends OdooRecord {
  product_id: [number, string] | false;
  min_quantity: number;
  fixed_price: number;
  date_start: string | false;
  date_end: string | false;
  applied_on: string;
  compute_price: string;
}

interface Options {
  customerFilter: unknown;
  productFilter: unknown;
  timeZone: string;
}

function readDomain(filter: unknown, name: string): Domain | undefined {
  if (filter === undefined) return undefined;
  if (!Array.isArray(filter)) throw invalidInput(`connector.json: "${name}.filter" must be an Odoo domain, such as [["category_id.name", "=", "Dealer"]].`);
  return filter;
}

function toSpecification(fields: string[]): Json {
  const specification: Json = {};

  for (const field of fields) {
    if (field.startsWith(attributePrefix)) {
      specification.product_template_attribute_value_ids = { fields: { name: {}, attribute_id: { fields: { name: {} } } } };
      continue;
    }

    const names = field.split('.');
    let level = specification;

    names.forEach((name, index) => {
      const entry = (level[name] ?? {}) as { fields?: Json };
      level[name] = entry;
      if (index < names.length - 1) level = entry.fields ??= {};
    });
  }

  return specification;
}

function readPath(value: unknown, names: string[]): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((item) => readPath(item, names)))];
  if (value === false || value === null || value === undefined || value === '') return [];
  const [name, ...rest] = names;
  if (name !== undefined) return readPath((value as Json)[name], rest);
  return [typeof value === 'object' ? String((value as OdooRecord).id) : String(value)];
}

function readField(record: OdooRecord, field: string): string[] {
  if (!field.startsWith(attributePrefix)) return readPath(record, field.split('.'));
  const attribute = field.slice(attributePrefix.length);
  const values = record.product_template_attribute_value_ids as { name: string; attribute_id: { name: string } }[];
  return values.filter((value) => value.attribute_id.name === attribute).map(({ name }) => name);
}

function toErpRecord(record: OdooRecord, code: unknown, name: unknown, fields: string[]): ErpRecord {
  const values = fields.map((field) => [field, readField(record, field)] as const);
  const several = values.find(([, found]) => found.length > 1);
  return {
    id: String(record.id),
    code: typeof code === 'string' && code !== '' ? code : `#${record.id}`,
    name: String(name),
    fields: Object.fromEntries(values.map(([field, found]) => [field, found[0] ?? ''])),
    ...(several && { problem: `it has several values in ${several[0]}: ${several[1].join(', ')}` }),
  };
}

export class Odoo implements Erp {
  readonly name = 'Odoo';
  readonly identity: string;
  readonly #http: HttpClient;
  readonly #config: OdooConfig;
  readonly #options: Options;
  readonly #headers: Record<string, string>;
  readonly #runtime: Runtime;
  #priceDecimals = 2;
  #company: Promise<{ id: number; currency: string }> | undefined;

  constructor(runtime: Runtime, config: OdooConfig, apiKey: string, options: Options) {
    this.identity = `Odoo ${config.url} ${config.database} company ${config.companyId ?? 'default'}`;
    this.#runtime = runtime;
    this.#config = config;
    this.#options = options;
    this.#headers = { Authorization: `Bearer ${apiKey}`, 'X-Odoo-Database': config.database };
    this.#http = new HttpClient({
      name: 'Odoo',
      baseUrl: config.url,
      runtime,
      describeError: (text) => (parseJson(text) as { message?: string } | undefined)?.message,
    });
  }

  async findProblems(): Promise<string[]> {
    const problems: string[] = [];
    const { id: company } = await this.#getCompany();

    for (const [model, operations] of [
      ['product.pricelist', ['create', 'write']],
      ['product.pricelist.item', ['create', 'write', 'unlink']],
      ['res.partner', ['write']],
    ] as const) {
      for (const operation of operations) {
        const isAllowed = await this.#call<boolean>(model, 'has_access', { operation }, true);
        if (!isAllowed) problems.push(`The Odoo user may not ${operation} ${model} records.`);
      }
    }

    const { uid } = await this.#call<{ uid: number }>('res.users', 'context_get', {}, true);

    if (!(await this.#call<boolean>('res.users', 'has_group', { ids: [uid], group_ext_id: 'product.group_product_pricelist' }, true))) {
      problems.push('Price lists are switched off in Odoo. Turn on Sales > Configuration > Settings > Pricelists.');
    }

    const priceLists = await this.#read('product.pricelist', [['company_id', 'in', [company, false]]], { name: {} });

    if (!priceLists.some(({ name }) => !isCopiedPriceListName(String(name)))) {
      problems.push('Odoo has no price list of its own. Create one, such as "Default", because otherwise Odoo would use a copied one for every customer without a price list.');
    }

    return problems;
  }

  async findWarnings(): Promise<string[]> {
    const { uid } = await this.#call<{ uid: number }>('res.users', 'context_get', {}, true);
    const limit = new Date(this.#runtime.now().getTime() + daysBeforeKeyWarning * 86_400_000);
    const keys = await this.#read('res.users.apikeys', [['user_id', '=', uid]], { name: {}, expiration_date: {} });
    const warnings = keys
      .filter(({ expiration_date }) => typeof expiration_date === 'string' && new Date(`${expiration_date.replace(' ', 'T')}Z`) < limit)
      .map(({ name, expiration_date }) => `The Odoo API key "${String(name)}" expires on ${String(expiration_date).slice(0, 10)}. Create a new one and set ODOO_API_KEY.`);
    const promotions = await this.#countPromotions();
    if (promotions > 0) warnings.push(`Odoo has ${promotions} active promotion(s), which can lower the copied prices on an order.`);
    return warnings;
  }

  async readCustomers(fields: string[], ids?: string[]): Promise<ErpCustomer[]> {
    const { currency } = await this.#getCompany();
    const filter = readDomain(this.#options.customerFilter, 'customers') ?? [['customer_rank', '>', 0]];
    const domain = ids ? [['id', 'in', ids.map(Number)]] : ['&', ['parent_id', '=', false], ...toSingleCondition(filter)];
    const priceList = { fields: { currency_id: { fields: { name: {} } } } };
    const records = await this.#read(
      'res.partner',
      domain,
      { ...toSpecification(fields), name: {}, ref: {}, specific_property_product_pricelist: priceList, property_product_pricelist: priceList },
      ids !== undefined,
    );

    return records.map((record) => {
      const specific = record.specific_property_product_pricelist as OdooRecord | false;
      const used = (specific || record.property_product_pricelist) as { currency_id: { name: string } } | false;
      return {
        ...toErpRecord(record, record.ref, record.name, fields),
        currency: used ? used.currency_id.name : currency,
        priceList: specific ? String(specific.id) : null,
      };
    });
  }

  async readProducts(fields: string[]): Promise<ErpProduct[]> {
    const { id: company } = await this.#getCompany();
    const filter = readDomain(this.#options.productFilter, 'products') ?? [['sale_ok', '=', true]];
    const records = await this.#read('product.product', filter, {
      ...toSpecification(fields),
      default_code: {},
      display_name: {},
      type: {},
      taxes_id: { fields: { price_include: {}, company_id: {} } },
    });

    return records.map((record) => {
      const product = toErpRecord(record, record.default_code, record.display_name, fields);
      const taxes = record.taxes_id as { price_include: boolean; company_id: number }[];
      if (record.type === 'combo') return { ...product, problem: 'it is a combo, which Odoo prices from its parts' };
      if (taxes.some((tax) => tax.price_include && tax.company_id === company)) return { ...product, problem: 'its sales price includes tax, but prices in Grula are net' };
      return product;
    });
  }

  findUnsupported(rows: PriceRow[]): string | undefined {
    const row = rows.find(({ price }) => Math.abs(price - Number(price.toFixed(this.#priceDecimals))) > 1e-9);
    return row && `Odoo keeps ${this.#priceDecimals} decimals, but the price is ${row.price}. Raise "Product Price" under Settings > Technical > Decimal Accuracy.`;
  }

  async readCopiedPriceLists(): Promise<CopiedPriceList[]> {
    const { id: company } = await this.#getCompany();
    const priceLists = await this.#read('product.pricelist', [['company_id', '=', company], ['name', '=like', 'Grula %']], { name: {} });
    return priceLists.map(({ id, name }) => ({ id: String(id), name: String(name) })).filter(({ name }) => isCopiedPriceListName(name));
  }

  async createPriceList(name: string, currency: string): Promise<string> {
    const { id: company } = await this.#getCompany();
    const [archived] = await this.#read('product.pricelist', [['company_id', '=', company], ['name', '=', name], ['active', '=', false]], { name: {} });

    if (archived) {
      await this.#call('product.pricelist', 'write', { ids: [archived.id], vals: { active: true } }, false);
      return String(archived.id);
    }

    const [currencyRecord] = await this.#read('res.currency', [['name', '=', currency]], { name: {} });
    if (!currencyRecord) throw invalidInput(`The currency ${currency} isn't active in Odoo.`);
    const [id] = await this.#call<number[]>(
      'product.pricelist',
      'create',
      { vals_list: [{ name, currency_id: currencyRecord.id, company_id: company, sequence: lastSequence }] },
      false,
    );
    return String(id);
  }

  async readPrices(priceListId: string): Promise<Map<string, StoredPriceRow[]>> {
    const items = await this.#readItems(priceListId);
    return Map.groupBy(items.map((item) => this.#toRow(item)), ({ productId }) => productId);
  }

  async changePrices(changesByPriceList: ReadonlyMap<string, PriceChange[]>): Promise<void> {
    for (const [priceListId, changes] of changesByPriceList) await this.#changePriceList(priceListId, changes);
  }

  async #changePriceList(priceListId: string, changes: PriceChange[]): Promise<void> {
    for (const part of chunk(changes, productsPerWrite)) {
      const commands = part.flatMap(({ productId, add, update, remove }) => [
        ...remove.map(({ id }) => [2, Number(id), 0]),
        ...update.map((row) => [1, Number(row.id), this.#toItem(row)]),
        ...add.map((row) => [
          0,
          0,
          { ...this.#toItem(row), min_quantity: row.minQuantity, applied_on: '0_product_variant', product_id: Number(productId), compute_price: 'fixed' },
        ]),
      ]);
      await this.#call('product.pricelist', 'write', { ids: [Number(priceListId)], vals: { item_ids: commands } }, false);
    }
  }

  async isPriceListInUse(priceListId: string): Promise<boolean> {
    const domain = [['specific_property_product_pricelist', '=', Number(priceListId)]];
    return (await this.#call<number>('res.partner', 'search_count', { domain }, true, { active_test: false })) > 0;
  }

  async retirePriceList(priceListId: string): Promise<void> {
    await this.#call('product.pricelist', 'write', { ids: [Number(priceListId)], vals: { active: false } }, false);
  }

  async assignPriceList(customerId: string, priceListId: string | null): Promise<void> {
    const vals = { specific_property_product_pricelist: priceListId === null ? false : Number(priceListId) };
    await this.#call('res.partner', 'write', { ids: [Number(customerId)], vals }, false);
  }

  async findCompetingPrices(): Promise<CompetingPrice[]> {
    return [];
  }

  #toItem({ from, to, price }: PriceRow): Json {
    return { fixed_price: price, date_start: from === null ? false : this.#toMoment(from, '00:00:00'), date_end: to === null ? false : this.#toMoment(to, '23:59:59') };
  }

  #toRow(item: OdooPriceItem): StoredPriceRow & { productId: string } {
    const readDay = (moment: string | false): Day | null => (moment === false ? null : dayOf(new Date(`${moment.replace(' ', 'T')}Z`), this.#options.timeZone));
    const from = readDay(item.date_start);
    const to = readDay(item.date_end);
    const row = { id: String(item.id), productId: item.product_id ? String(item.product_id[0]) : '', minQuantity: item.min_quantity, from, to, price: item.fixed_price };
    const written = this.#toItem(row);
    const isOwn =
      item.applied_on === '0_product_variant' && item.compute_price === 'fixed' && written.date_start === item.date_start && written.date_end === item.date_end;
    return isOwn ? row : { ...row, isForeign: true };
  }

  #toMoment(day: Day, time: string): string {
    return toInstant(day, time, this.#options.timeZone).toISOString().slice(0, 19).replace('T', ' ');
  }

  async #readItems(priceListId: string): Promise<OdooPriceItem[]> {
    const fields = ['product_id', 'min_quantity', 'fixed_price', 'date_start', 'date_end', 'applied_on', 'compute_price'];
    const items: OdooPriceItem[] = [];

    for (;;) {
      const domain = [['pricelist_id', '=', Number(priceListId)], ['id', '>', items.at(-1)?.id ?? 0]];
      const page = await this.#call<OdooPriceItem[]>('product.pricelist.item', 'search_read', { domain, fields, limit: recordsPerPage, order: 'id' }, true);
      items.push(...page);
      if (page.length < recordsPerPage) return items;
    }
  }

  async #read(model: string, domain: Domain, specification: Json, includeArchived = false): Promise<OdooRecord[]> {
    const records: OdooRecord[] = [];

    for (;;) {
      const { records: page } = await this.#call<{ records: OdooRecord[] }>(
        model,
        'web_search_read',
        { domain: ['&', ['id', '>', records.at(-1)?.id ?? 0], ...toSingleCondition(domain)], specification, limit: recordsPerPage, order: 'id' },
        true,
        includeArchived ? { active_test: false } : {},
      );
      records.push(...page);
      if (page.length < recordsPerPage) return records;
    }
  }

  async #countPromotions(): Promise<number> {
    try {
      const domain = [['program_type', 'in', ['promotion', 'promo_code', 'buy_x_get_y', 'next_order_coupons']]];
      return await this.#call<number>('loyalty.program', 'search_count', { domain }, true);
    } catch (error) {
      if (error instanceof HttpError && [403, 404].includes(error.status)) return 0;
      throw error;
    }
  }

  #getCompany(): Promise<{ id: number; currency: string }> {
    this.#company ??= this.#readCompany();
    return this.#company;
  }

  async #readCompany(): Promise<{ id: number; currency: string }> {
    let id = this.#config.companyId;

    if (id === undefined) {
      const { uid } = await this.#send<{ uid: number }>('res.users', 'context_get', {}, true);
      const [user] = await this.#send<{ company_id: [number, string] }[]>('res.users', 'read', { ids: [uid], fields: ['company_id'] }, true);
      id = (user as { company_id: [number, string] }).company_id[0];
    }

    const [company] = await this.#send<{ currency_id: [number, string] }[]>('res.company', 'read', { ids: [id], fields: ['currency_id'] }, true);
    this.#priceDecimals = await this.#send<number>('decimal.precision', 'precision_get', { application: 'Product Price' }, true);
    return { id, currency: (company as { currency_id: [number, string] }).currency_id[1] };
  }

  async #call<T>(model: string, method: string, args: Json, canRepeat: boolean, context: Json = {}): Promise<T> {
    const { id } = await this.#getCompany();
    return this.#send(model, method, { ...args, context: { allowed_company_ids: [id], ...context } }, canRepeat);
  }

  async #send<T>(model: string, method: string, body: Json, canRepeat: boolean): Promise<T> {
    try {
      const response = await this.#http.send({ method: 'POST', path: `/json/2/${model}/${method}`, headers: this.#headers, body, canRepeat });
      return JSON.parse(response.text) as T;
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        throw new ConnectorError(ExitCode.InvalidInput, 'Odoo did not accept ODOO_API_KEY. Keys expire after at most three months.');
      }

      throw error;
    }
  }
}

function toSingleCondition(domain: Domain): Domain {
  let missing = 1;
  let conditions = 0;

  for (const token of domain) {
    if (token === '&' || token === '|') missing += 1;
    else if (token !== '!') {
      missing -= 1;
      if (missing === 0) {
        conditions += 1;
        missing = 1;
      }
    }
  }

  return conditions === 0 ? [[1, '=', 1]] : [...new Array<string>(conditions - 1).fill('&'), ...domain];
}
