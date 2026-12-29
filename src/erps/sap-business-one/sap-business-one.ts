import { mapConcurrently } from '../../concurrency.ts';
import type { SapBusinessOneConfig } from '../../config.ts';
import { addDays, type Day, dayOf } from '../../days.ts';
import type {
  CompetingPrice,
  CopiedPrices,
  CopiedPriceList,
  CustomerPrices,
  Erp,
  ErpCustomer,
  ErpProduct,
  ErpRecord,
  PriceChange,
  PriceRow,
  StoredPriceRow,
} from '../erp.ts';
import { ConnectorError, ExitCode, invalidInput, stopped } from '../../errors.ts';
import { HttpClient, HttpError, type HttpResponse, parseJson } from '../../http.ts';
import { isCopiedPriceListName } from '../../price-copy.ts';
import type { Runtime } from '../../runtime.ts';

const recordsPerPage = 100;
const parallelWrites = 4;
const idsPerFilter = 20;
/** Periods of special prices need both dates. */
const firstDay: Day = '2000-01-01';
const lastDay: Day = '2099-12-31';
const allCurrencies = '##';

type Json = Record<string, unknown>;

interface Options {
  customerFilter: unknown;
  productFilter: unknown;
  timeZone: string;
}

interface Company {
  localCurrency: string;
  isoByCode: Map<string, string>;
  codeByIso: Map<string, string>;
}

interface PriceListRecord {
  PriceListNo: number;
  PriceListName: string;
  BasePriceList: number;
  IsGrossPrice: string;
  Active: string;
}

interface ItemRecord extends Json {
  ItemCode: string;
  ItemPrices: { PriceList: number; Price: number | null; Currency: string | null }[];
}

interface SpecialPriceRecord {
  CardCode: string;
  ItemCode: string;
  SpecialPriceDataAreas?: {
    DateFrom: string;
    Dateto: string | null;
    SpecialPrice: number;
    SpecialPriceQuantityAreas?: { Quantity: number; SpecialPrice: number }[];
  }[];
}

interface DiscountGroupRecord {
  AbsEntry: number;
  Type: string;
  ObjectCode: string | null;
  Active: string;
  ValidTo: string | null;
}

interface AgreementRecord {
  AgreementNo: number;
  BPCode: string;
  Status: string;
  EndDate: string | null;
}

function readFilter(filter: unknown, name: string, fallback: string): string {
  if (filter === undefined) return fallback;
  if (typeof filter !== 'string') throw invalidInput(`connector.json: "${name}.filter" must be a Service Layer filter, such as "GroupCode eq 105".`);
  return `${fallback} and (${filter})`;
}

function quote(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

function toErpRecord(record: Json, code: string, name: unknown, fields: string[]): ErpRecord {
  const values = fields.map((field) => {
    if (!(field in record)) throw invalidInput(`SAP Business One has no field "${field}" for ${code}.`);
    return [field, String(record[field] ?? '')];
  });
  return { id: code, code, name: String(name ?? code), fields: Object.fromEntries(values) as Record<string, string> };
}

function splitIntoPeriods(rows: PriceRow[]): { from: Day; to: Day; base: number; tiers: PriceRow[] }[] {
  const boundaries = [...new Set(rows.flatMap(({ from, to }) => [from ?? firstDay, addDays(to ?? lastDay, 1)]))].sort();

  return boundaries.slice(0, -1).flatMap((from, index) => {
    const to = addDays(boundaries[index + 1] as Day, -1);
    const valid = rows.filter((row) => (row.from ?? firstDay) <= from && (row.to ?? lastDay) >= to);
    const base = valid.find(({ minQuantity }) => minQuantity === 0);
    return base ? [{ from, to, base: base.price, tiers: valid.filter(({ minQuantity }) => minQuantity > 0) }] : [];
  });
}

function joinPeriods(rows: StoredPriceRow[]): StoredPriceRow[] {
  const joined: StoredPriceRow[] = [];

  for (const row of rows.sort((first, second) => first.minQuantity - second.minQuantity || (first.from ?? '').localeCompare(second.from ?? ''))) {
    const last = joined.at(-1);
    if (last?.minQuantity === row.minQuantity && last.price === row.price && last.to !== null && addDays(last.to, 1) === row.from) last.to = row.to;
    else joined.push(row);
  }

  return joined;
}

export class SapBusinessOne implements Erp {
  readonly name = 'SAP Business One';
  readonly identity: string;
  readonly customerPrices: CustomerPrices;
  readonly #http: HttpClient;
  readonly #config: SapBusinessOneConfig;
  readonly #password: string;
  readonly #options: Options;
  readonly #runtime: Runtime;
  #session: Promise<string> | undefined;
  #company: Promise<Company> | undefined;
  #items: Promise<ItemRecord[]> | undefined;
  #priceDecimals = 6;

  constructor(runtime: Runtime, config: SapBusinessOneConfig, password: string, options: Options) {
    this.identity = `SAP Business One ${config.url} ${config.companyDatabase}`;
    this.#runtime = runtime;
    this.#config = config;
    this.#password = password;
    this.#options = options;
    this.#http = new HttpClient({ name: 'SAP Business One', baseUrl: config.url, runtime, describeError });
    this.customerPrices = {
      read: (customerId) => this.#readSpecialPrices(customerId),
      change: (customer, changes) => this.#changeSpecialPrices(customer, changes),
    };
  }

  async findProblems(): Promise<string[]> {
    await this.#getCompany();
    return [];
  }

  async findWarnings(): Promise<string[]> {
    return [];
  }

  async close(): Promise<void> {
    if (!this.#session) return;
    await this.#send('POST', '/Logout', false);
    this.#session = undefined;
  }

  async readCustomers(fields: string[], ids?: string[]): Promise<ErpCustomer[]> {
    const { localCurrency, isoByCode } = await this.#getCompany();
    const select = [...new Set(['CardCode', 'CardName', 'Currency', 'PriceListNum', ...fields])].join(',');
    const filters: string[] = [];

    if (ids) {
      for (let index = 0; index < ids.length; index += idsPerFilter) {
        filters.push(ids.slice(index, index + idsPerFilter).map((id) => `CardCode eq ${quote(id)}`).join(' or '));
      }
    } else {
      filters.push(readFilter(this.#options.customerFilter, 'customers', "CardType eq 'cCustomer'"));
    }

    const records = await mapConcurrently(filters, 1, ($filter) => this.#readAll<Json>('/BusinessPartners', { $select: select, $filter, $orderby: 'CardCode' }));

    return records.flat().map((record) => {
      const code = String(record.CardCode);
      const currencyCode = String(record.Currency ?? allCurrencies);
      const currency = isoByCode.get(currencyCode === allCurrencies ? localCurrency : currencyCode);
      return {
        ...toErpRecord(record, code, record.CardName, fields),
        currency: currency ?? '',
        priceList: record.PriceListNum === null || record.PriceListNum === undefined ? null : String(record.PriceListNum),
        ...(!currency && { problem: `its currency "${currencyCode}" has no three-letter international code` }),
      };
    });
  }

  async readProducts(fields: string[]): Promise<ErpProduct[]> {
    const select = [...new Set(['ItemCode', 'ItemName', 'TreeType', ...fields])].join(',');
    const $filter = readFilter(this.#options.productFilter, 'products', "SalesItem eq 'tYES'");
    const records = await this.#readAll<Json>('/Items', { $select: select, $filter, $orderby: 'ItemCode' });
    return records.map((record) => ({
      ...toErpRecord(record, String(record.ItemCode), record.ItemName, fields),
      ...(record.TreeType === 'iTemplateTree' && { problem: 'it is a template bill of materials, which SAP Business One prices from its parts' }),
    }));
  }

  findUnsupported(rows: PriceRow[]): string | undefined {
    const row = rows.find(({ price }) => Math.abs(price - Number(price.toFixed(this.#priceDecimals))) > 1e-9);
    return row && `SAP Business One keeps ${this.#priceDecimals} decimals, but the price is ${row.price}. Raise the decimals of prices under Administration > System Initialization > General Settings > Display.`;
  }

  async readCopiedPriceLists(): Promise<CopiedPriceList[]> {
    const priceLists = await this.#readPriceLists();
    return priceLists.filter(({ Active }) => Active !== 'tNO').map(({ PriceListNo, PriceListName }) => ({ id: String(PriceListNo), name: PriceListName }));
  }

  async createPriceList(name: string): Promise<string> {
    const inactive = (await this.#readPriceLists()).find(({ PriceListName }) => PriceListName === name);
    if (inactive) await this.#send('PATCH', `/PriceLists(${inactive.PriceListNo})`, true, { body: { Active: 'tYES' } });
    else await this.#send('POST', '/PriceLists', false, { body: { PriceListName: name, IsGrossPrice: 'tNO' } });

    this.#items = undefined;
    const created = (await this.#readPriceLists()).find(({ PriceListName }) => PriceListName === name);
    if (!created) throw stopped(`SAP Business One accepted the price list "${name}", but doesn't return it.`);
    const id = created.PriceListNo;

    if (created.BasePriceList !== id) {
      await this.#send('PATCH', `/PriceLists(${id})`, true, { body: { BasePriceList: id, Factor: 1 } });
    }

    const [checked] = await this.#readAll<PriceListRecord>('/PriceLists', { $filter: `PriceListNo eq ${id}` });

    if (checked?.BasePriceList !== id || checked.IsGrossPrice === 'tYES') {
      throw stopped(`The price list "${name}" must be based on itself and hold net prices. Correct it under Inventory > Price Lists.`);
    }

    return String(id);
  }

  async readPrices(priceListId: string): Promise<Map<string, StoredPriceRow[]>> {
    const priceListNumber = Number(priceListId);
    const items = await this.#getItems();
    return new Map(
      items.flatMap(({ ItemCode, ItemPrices }): [string, StoredPriceRow[]][] => {
        const price = ItemPrices.find(({ PriceList }) => PriceList === priceListNumber)?.Price;
        return price ? [[ItemCode, [{ id: ItemCode, minQuantity: 0, from: null, to: null, price }]]] : [];
      }),
    );
  }

  async changePrices(changesByPriceList: ReadonlyMap<string, PriceChange[]>): Promise<void> {
    const { codeByIso } = await this.#getCompany();
    const names = new Map((await this.#readPriceLists()).map(({ PriceListNo, PriceListName }) => [String(PriceListNo), PriceListName]));
    const pricesByItem = new Map<string, { PriceList: number; Price: number; Currency: string }[]>();

    for (const [priceListId, changes] of changesByPriceList) {
      const iso = (names.get(priceListId) as string).split(' ')[1] as string;

      for (const { productId, rows } of changes) {
        const price = { PriceList: Number(priceListId), Price: rows[0]?.price ?? 0, Currency: codeByIso.get(iso) as string };
        pricesByItem.set(productId, [...(pricesByItem.get(productId) ?? []), price]);
      }
    }

    this.#items = undefined;
    await mapConcurrently([...pricesByItem], parallelWrites, ([itemCode, ItemPrices]) =>
      this.#send('PATCH', `/Items(${encodeURIComponent(quote(itemCode))})`, true, { body: { ItemPrices } }),
    );
  }

  async isPriceListInUse(priceListId: string): Promise<boolean> {
    const users = await this.#read<Json>('/BusinessPartners', { $select: 'CardCode', $filter: `PriceListNum eq ${priceListId}`, $top: '1' });
    return users.length > 0;
  }

  async retirePriceList(priceListId: string): Promise<void> {
    this.#items = undefined;

    try {
      await this.#send('DELETE', `/PriceLists(${priceListId})`, false);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      await this.#send('PATCH', `/PriceLists(${priceListId})`, true, { body: { Active: 'tNO' } });
    }
  }

  async assignPriceList(customerId: string, priceListId: string | null): Promise<void> {
    if (priceListId === null) throw invalidInput(`${customerId} had no price list before. Choose one in SAP Business One.`);
    await this.#send('PATCH', `/BusinessPartners(${encodeURIComponent(quote(customerId))})`, true, { body: { PriceListNum: Number(priceListId) } });
  }

  async findCompetingPrices(customers: ErpCustomer[], copiedPrices: CopiedPrices): Promise<CompetingPrice[]> {
    const today = dayOf(this.#runtime.now(), this.#options.timeZone);
    const [partners, specialPrices, discountGroups, agreements] = await Promise.all([
      this.#readAll<{ CardCode: string; GroupCode: number; DiscountPercent: number | null }>('/BusinessPartners', {
        $select: 'CardCode,GroupCode,DiscountPercent',
        $filter: "CardType eq 'cCustomer'",
        $orderby: 'CardCode',
      }),
      this.#readAll<SpecialPriceRecord>('/SpecialPrices', { $select: 'CardCode,ItemCode', $orderby: 'CardCode,ItemCode' }),
      this.#readAll<DiscountGroupRecord>('/EnhancedDiscountGroups', { $orderby: 'AbsEntry' }),
      this.#readAll<AgreementRecord>('/BlanketAgreements', { $select: 'AgreementNo,BPCode,Status,EndDate', $orderby: 'AgreementNo' }),
    ]);
    const chosen = new Set(customers.map(({ id }) => id));
    const isCurrent = (to: string | null): boolean => !to || to.slice(0, 10) >= today;
    const groups = discountGroups.filter(({ Active, ValidTo, Type }) => Active !== 'tNO' && isCurrent(ValidTo) && !Type.includes('Vendor'));
    const anyProduct = 'any product';

    return [
      ...partners
        .filter(({ CardCode }) => chosen.has(CardCode))
        .flatMap(({ CardCode, GroupCode, DiscountPercent }) => {
          const matches = groups.filter(({ Type, ObjectCode }) => {
            if (Type === 'dgt_CustomerGroup') return String(ObjectCode) === String(GroupCode);
            return ObjectCode === CardCode || !ObjectCode || ObjectCode === '0';
          });
          return [
            ...(DiscountPercent ? [{ customerId: CardCode, product: anyProduct, description: `the customer has a discount of ${DiscountPercent}% on every document` }] : []),
            ...matches.map(({ AbsEntry }) => ({ customerId: CardCode, product: anyProduct, description: `discount group ${AbsEntry} comes before price lists` })),
          ];
        }),
      ...specialPrices
        .filter(({ CardCode, ItemCode }) => copiedPrices.get(CardCode)?.has(ItemCode))
        .map(({ CardCode, ItemCode }) => ({ customerId: CardCode, product: ItemCode, description: 'a special price for this customer comes before price lists' })),
      ...agreements
        .filter(({ BPCode, Status, EndDate }) => chosen.has(BPCode) && Status === 'asApproved' && isCurrent(EndDate))
        .map(({ AgreementNo, BPCode }) => ({ customerId: BPCode, product: anyProduct, description: `blanket agreement ${AgreementNo} comes before price lists` })),
    ];
  }

  async #readSpecialPrices(customerId: string): Promise<Map<string, StoredPriceRow[]>> {
    const records = await this.#readAll<SpecialPriceRecord>('/SpecialPrices', { $filter: `CardCode eq ${quote(customerId)}`, $orderby: 'ItemCode' });
    return new Map(
      records.map(({ ItemCode, SpecialPriceDataAreas = [] }) => {
        const rows = SpecialPriceDataAreas.flatMap(({ DateFrom, Dateto, SpecialPrice, SpecialPriceQuantityAreas = [] }) => {
          const from = DateFrom.slice(0, 10);
          const to = (Dateto ?? lastDay).slice(0, 10);
          return [{ Quantity: 0, SpecialPrice }, ...SpecialPriceQuantityAreas].map(({ Quantity, SpecialPrice: price }) => ({
            id: ItemCode,
            minQuantity: Quantity,
            from,
            to,
            price,
          }));
        });
        return [
          ItemCode,
          joinPeriods(rows).map((row) => ({ ...row, from: row.from === firstDay ? null : row.from, to: row.to === lastDay ? null : row.to })),
        ];
      }),
    );
  }

  async #changeSpecialPrices({ id, currency }: ErpCustomer, changes: PriceChange[]): Promise<void> {
    const { codeByIso } = await this.#getCompany();
    const today = dayOf(this.#runtime.now(), this.#options.timeZone);
    const PriceCurrency = codeByIso.get(currency) as string;
    const stored = new Set((await this.#readSpecialPrices(id)).keys());

    await mapConcurrently(changes, parallelWrites, async ({ productId, rows }) => {
      const path = `/SpecialPrices(${encodeURIComponent(`CardCode=${quote(id)},ItemCode=${quote(productId)}`)})`;

      if (rows.length === 0) {
        if (stored.has(productId)) await this.#send('DELETE', path, true);
        return;
      }

      const periods = splitIntoPeriods(rows);
      const current = periods.find(({ from, to }) => from <= today && to >= today) ?? periods[0];
      const body = {
        PriceListNum: 0,
        AutoUpdate: 'tNO',
        Price: current?.base,
        Currency: PriceCurrency,
        SpecialPriceDataAreas: periods.map(({ from, to, base, tiers }) => ({
          DateFrom: from,
          Dateto: to,
          PriceListNo: 0,
          AutoUpdate: 'tNO',
          SpecialPrice: base,
          PriceCurrency,
          SpecialPriceQuantityAreas: tiers.map(({ minQuantity, price }) => ({ Quantity: minQuantity, SpecialPrice: price, PriceCurrency })),
        })),
      };

      if (stored.has(productId)) await this.#send('PATCH', path, true, { body, headers: { 'B1S-ReplaceCollectionsOnPatch': 'true' } });
      else await this.#send('POST', '/SpecialPrices', false, { body: { CardCode: id, ItemCode: productId, ...body } });
    });
  }

  async #readPriceLists(): Promise<PriceListRecord[]> {
    const priceLists = await this.#readAll<PriceListRecord>('/PriceLists', { $orderby: 'PriceListNo' });
    return priceLists.filter(({ PriceListName }) => isCopiedPriceListName(PriceListName));
  }

  #getItems(): Promise<ItemRecord[]> {
    this.#items ??= this.#readAll<ItemRecord>('/Items', { $select: 'ItemCode,ItemPrices', $filter: "SalesItem eq 'tYES'", $orderby: 'ItemCode' });
    return this.#items;
  }

  #getCompany(): Promise<Company> {
    this.#company ??= this.#readCompany();
    return this.#company;
  }

  async #readCompany(): Promise<Company> {
    const admin = await this.#getJson<{ LocalCurrency: string; PriceAccuracy: number }>('/CompanyService_GetAdminInfo');
    const currencies = await this.#readAll<{ Code: string; DocumentsCode: string | null }>('/Currencies', { $select: 'Code,DocumentsCode', $orderby: 'Code' });
    const isoByCode = new Map<string, string>();

    for (const { Code, DocumentsCode } of currencies) {
      const iso = [Code, DocumentsCode ?? ''].map((text) => text.trim().toUpperCase()).find((text) => /^[A-Z]{3}$/.test(text));
      if (iso) isoByCode.set(Code, iso);
    }

    this.#priceDecimals = admin.PriceAccuracy;
    return {
      localCurrency: admin.LocalCurrency,
      isoByCode,
      codeByIso: new Map([...isoByCode].map(([code, iso]) => [iso, code])),
    };
  }

  async #read<T>(path: string, query: Record<string, string>): Promise<T[]> {
    return (await this.#getJson<{ value: T[] }>(path, query)).value;
  }

  async #readAll<T>(path: string, query: Record<string, string>): Promise<T[]> {
    const records: T[] = [];

    for (;;) {
      const page = await this.#getJson<{ value: T[]; '@odata.nextLink'?: string; 'odata.nextLink'?: string }>(path, { ...query, $skip: String(records.length) });
      records.push(...page.value);
      if (page.value.length === 0 || !(page['@odata.nextLink'] ?? page['odata.nextLink'])) return records;
    }
  }

  async #getJson<T>(path: string, query?: Record<string, string>): Promise<T> {
    const { text } = await this.#send('GET', path, true, { ...(query && { query }), headers: { Prefer: `odata.maxpagesize=${recordsPerPage}` } });
    return JSON.parse(text) as T;
  }

  async #send(
    method: string,
    path: string,
    canRepeat: boolean,
    { query, body, headers }: { query?: Record<string, string>; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<HttpResponse> {
    for (let isRetry = false; ; isRetry = true) {
      this.#session ??= this.#logIn();
      const session = this.#session;
      const Cookie = await session;

      try {
        return await this.#http.send({ method, path, canRepeat, body, ...(query && { query }), headers: { ...headers, Cookie } });
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 401 || isRetry) throw error;
        if (this.#session === session) this.#session = undefined;
      }
    }
  }

  async #logIn(): Promise<string> {
    const { companyDatabase, user } = this.#config;

    try {
      const { headers } = await this.#http.send({
        method: 'POST',
        path: '/Login',
        body: { CompanyDB: companyDatabase, UserName: user, Password: this.#password },
        canRepeat: true,
      });
      return headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ');
    } catch (error) {
      if (error instanceof HttpError && [400, 401].includes(error.status)) {
        throw new ConnectorError(ExitCode.InvalidInput, `SAP Business One did not accept the user, SAP_PASSWORD or company database (${error.reason}).`);
      }

      throw error;
    }
  }
}

function describeError(text: string): string | undefined {
  const message = (parseJson(text) as { error?: { message?: string | { value?: string } } } | undefined)?.error?.message;
  return typeof message === 'string' ? message : message?.value;
}
