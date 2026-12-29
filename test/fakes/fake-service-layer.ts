import { FakeServer, type FakeRequest, type FakeResponse } from './fake-server.ts';

type Json = Record<string, unknown>;

interface QuantityArea {
  Quantity: number;
  SpecialPrice: number;
}

interface DataArea {
  DateFrom: string;
  Dateto: string;
  SpecialPrice: number;
  SpecialPriceQuantityAreas: QuantityArea[];
}

interface SpecialPrice extends Json {
  CardCode: string;
  ItemCode: string;
  Price: number;
  SpecialPriceDataAreas: DataArea[];
}

const writableFields: Record<string, string[]> = {
  Items: ['ItemPrices'],
  BusinessPartners: ['PriceListNum'],
  PriceLists: ['PriceListName', 'BasePriceList', 'Factor', 'IsGrossPrice', 'Active'],
  SpecialPrices: ['CardCode', 'ItemCode', 'PriceListNum', 'AutoUpdate', 'Price', 'Currency', 'SpecialPriceDataAreas'],
  SpecialPriceDataAreas: ['DateFrom', 'Dateto', 'PriceListNo', 'AutoUpdate', 'SpecialPrice', 'PriceCurrency', 'SpecialPriceQuantityAreas'],
  SpecialPriceQuantityAreas: ['Quantity', 'SpecialPrice', 'PriceCurrency'],
};

const keys: Record<string, string> = {
  BusinessPartners: 'CardCode',
  Items: 'ItemCode',
  PriceLists: 'PriceListNo',
  SpecialPrices: 'ItemCode',
  Currencies: 'Code',
  EnhancedDiscountGroups: 'AbsEntry',
  BlanketAgreements: 'AgreementNo',
};

class Refusal extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Behaves like Service Layer 10.0 as SAP describes it in its reference and its course on prices. */
export class FakeServiceLayer {
  readonly server = new FakeServer((request) => this.#answerOrRefuse(request));
  readonly tables: Record<string, Json[]> = {
    Currencies: [
      { Code: '$', DocumentsCode: 'USD' },
      { Code: 'EUR', DocumentsCode: 'EUR' },
    ],
    PriceLists: [{ PriceListNo: 1, PriceListName: 'Base Price', BasePriceList: 1, Factor: 1, IsGrossPrice: 'tNO', Active: 'tYES' }],
    BusinessPartners: [],
    Items: [],
    SpecialPrices: [],
    EnhancedDiscountGroups: [],
    BlanketAgreements: [],
  };
  readonly sessions = new Set<string>();
  logins = 0;
  onItemUpdate: (() => void) | undefined;

  addCustomer(CardCode: string, fields: Json = {}): void {
    this.table('BusinessPartners').push({ CardCode, CardName: `Name of ${CardCode}`, CardType: 'cCustomer', Currency: '##', PriceListNum: 1, GroupCode: 100, DiscountPercent: 0, ...fields });
  }

  addItem(ItemCode: string, price: number, fields: Json = {}): void {
    this.table('Items').push({ ItemCode, ItemName: `Name of ${ItemCode}`, SalesItem: 'tYES', TreeType: 'iNotATree', ItemPrices: [{ PriceList: 1, Price: price, Currency: '$' }], ...fields });
  }

  table<T = Json>(name: string): T[] {
    return this.tables[name] as T[];
  }

  find(table: string, key: string | number): Json {
    const record = this.table(table).find((candidate) => candidate[keys[table] as string] === key);
    if (!record) throw new Refusal(404, `No matching records found (ODBC -2028) ${table} ${key}`);
    return record;
  }

  /** The price of an order line: the customer's special price, otherwise the price list. */
  orderPrice(cardCode: string, itemCode: string, day: string, quantity: number): number {
    const special = this.table<SpecialPrice>('SpecialPrices').find(({ CardCode, ItemCode }) => CardCode === cardCode && ItemCode === itemCode);

    if (special) {
      const area = special.SpecialPriceDataAreas.find(({ DateFrom, Dateto }) => DateFrom <= day && Dateto >= day);
      const tier = area?.SpecialPriceQuantityAreas.filter(({ Quantity }) => Quantity <= quantity).sort((first, second) => second.Quantity - first.Quantity)[0];
      return tier?.SpecialPrice ?? area?.SpecialPrice ?? special.Price;
    }

    const { PriceListNum } = this.find('BusinessPartners', cardCode);
    const prices = this.find('Items', itemCode).ItemPrices as { PriceList: number; Price: number }[];
    return prices.find(({ PriceList }) => PriceList === PriceListNum)?.Price ?? 0;
  }

  #answerOrRefuse(request: FakeRequest): FakeResponse {
    try {
      return this.#answer(request);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { status: error.status, body: { error: { code: '-1', message: error.message } } };
    }
  }

  #answer({ method, path, query, headers, body }: FakeRequest): FakeResponse {
    if (path === '/Login') {
      const { Password } = body as Json;
      if (Password !== 'secret') throw new Refusal(401, 'Invalid login credential.');
      this.logins += 1;
      this.sessions.add(`s${this.logins}`);
      return { body: { SessionId: `s${this.logins}` }, headers: { 'Set-Cookie': [`B1SESSION=s${this.logins};HttpOnly;`, 'ROUTEID=.node1; path=/'] } };
    }

    const session = /B1SESSION=(\w+)/.exec(headers.cookie ?? '')?.[1] ?? '';
    if (!this.sessions.has(session)) throw new Refusal(401, 'Invalid session or session already timeout.');

    if (path === '/Logout') {
      this.sessions.delete(session);
      return {};
    }

    if (path === '/CompanyService_GetAdminInfo') return { body: { LocalCurrency: '$', PriceAccuracy: 2 } };
    const [, table = '', key] = /^\/(\w+)(?:\((.+)\))?$/.exec(path) ?? [];
    if (!this.tables[table]) throw new Refusal(404, `Unrecognized resource path ${path}`);
    if (method === 'GET') return this.#read(table, query, Number(/maxpagesize=(\d+)/.exec(String(headers.prefer))?.[1] ?? 20));
    if (body) checkFields(table, body as Json);

    if (method === 'POST') this.#create(table, body as Json);
    else if (method === 'PATCH') this.#update(table, key ?? '', body as Json, headers['b1s-replacecollectionsonpatch'] === 'true');
    else this.#delete(table, key ?? '');
    return {};
  }

  #read(table: string, query: URLSearchParams, pageSize: number): FakeResponse {
    const select = query.get('$select')?.split(',');
    const skip = Number(query.get('$skip') ?? 0);
    const matches = this.table(table).filter((record) => matchesFilter(record, query.get('$filter')));
    const sorted = matches.sort((first, second) => (String(first[keys[table] as string]) < String(second[keys[table] as string]) ? -1 : 1));
    const page = sorted.slice(skip, skip + Math.min(pageSize, Number(query.get('$top') ?? pageSize)));
    const value = page.map((record) => {
      if (!select) return record;
      const unknown = select.find((name) => !(name in record));
      if (unknown) throw new Refusal(400, `Property '${unknown}' of '${table}' is invalid`);
      return Object.fromEntries(select.map((name) => [name, record[name]]));
    });
    return { body: { value, ...(skip + page.length < matches.length && !query.has('$top') && { '@odata.nextLink': `${table}?$skip=${skip + page.length}` }) } };
  }

  #create(table: string, body: Json): void {
    if (table === 'PriceLists') {
      const PriceListNo = Math.max(...this.table('PriceLists').map((list) => Number(list.PriceListNo))) + 1;
      this.table('PriceLists').push({ PriceListNo, BasePriceList: 1, Factor: 1, IsGrossPrice: 'tNO', Active: 'tYES', ...body });
      for (const item of this.table('Items')) {
        const prices = item.ItemPrices as Json[];
        prices.push({ PriceList: PriceListNo, Price: prices[0]?.Price, Currency: prices[0]?.Currency });
      }
      return;
    }

    if (table !== 'SpecialPrices') throw new Refusal(400, `The connector may not create ${table}`);
    if (String(body.CardCode).startsWith('*')) throw new Refusal(400, 'Invalid BP code');
    this.find('BusinessPartners', String(body.CardCode));
    this.find('Items', String(body.ItemCode));
    if (this.table('SpecialPrices').some(({ CardCode, ItemCode }) => CardCode === body.CardCode && ItemCode === body.ItemCode)) throw new Refusal(400, 'This entry already exists');
    checkPeriods(body as SpecialPrice);
    this.table('SpecialPrices').push({ SpecialPriceDataAreas: [], ...body });
  }

  #update(table: string, key: string, body: Json, replacesCollections: boolean): void {
    if (table === 'SpecialPrices') {
      const special = this.#findSpecialPrice(key);
      const areas = body.SpecialPriceDataAreas as DataArea[];
      const updated = { ...special, ...body, SpecialPriceDataAreas: replacesCollections ? areas : [...special.SpecialPriceDataAreas, ...areas] };
      checkPeriods(updated);
      Object.assign(special, updated);
      return;
    }

    const record = this.find(table, key.startsWith("'") ? key.slice(1, -1).replaceAll("''", "'") : Number(key));

    if (table === 'Items') {
      this.onItemUpdate?.();
      for (const price of body.ItemPrices as Json[]) {
        if (!this.table('Currencies').some(({ Code }) => Code === price.Currency)) throw new Refusal(400, `Invalid currency ${String(price.Currency)}`);
        const existing = (record.ItemPrices as Json[]).find(({ PriceList }) => PriceList === price.PriceList);
        if (!existing) throw new Refusal(400, 'Invalid price list');
        Object.assign(existing, price);
      }
      return;
    }

    if (table === 'PriceLists' && body.BasePriceList === record.PriceListNo) {
      for (const item of this.table('Items')) {
        const price = (item.ItemPrices as Json[]).find(({ PriceList }) => PriceList === record.PriceListNo);
        if (price) price.Price = 0;
      }
    }

    if (table === 'BusinessPartners') this.find('PriceLists', Number(body.PriceListNum));
    Object.assign(record, body);
  }

  #delete(table: string, key: string): void {
    if (table === 'SpecialPrices') {
      this.tables.SpecialPrices = this.table('SpecialPrices').filter((record) => record !== this.#findSpecialPrice(key));
      return;
    }

    if (table !== 'PriceLists') throw new Refusal(400, `The connector may not delete ${table}`);
    if (this.table('BusinessPartners').some(({ PriceListNum }) => PriceListNum === Number(key))) throw new Refusal(400, 'Price list is linked to a business partner');
    this.tables.PriceLists = this.table('PriceLists').filter(({ PriceListNo }) => PriceListNo !== Number(key));
    for (const item of this.table('Items')) item.ItemPrices = (item.ItemPrices as Json[]).filter(({ PriceList }) => PriceList !== Number(key));
  }

  #findSpecialPrice(key: string): SpecialPrice {
    const [, card, item] = /^CardCode='(.+)',ItemCode='(.+)'$/.exec(key) ?? [];
    const special = this.table<SpecialPrice>('SpecialPrices').find(({ CardCode, ItemCode }) => CardCode === card?.replaceAll("''", "'") && ItemCode === item?.replaceAll("''", "'"));
    if (!special) throw new Refusal(404, `No special price ${key}`);
    return special;
  }
}

function checkFields(type: string, body: Json): void {
  for (const [name, value] of Object.entries(body)) {
    if (!writableFields[type]?.includes(name)) throw new Refusal(400, `Property '${name}' of '${type}' is invalid`);
    if (name in writableFields) for (const line of value as Json[]) checkFields(name, line);
  }
}

function checkPeriods({ SpecialPriceDataAreas }: SpecialPrice): void {
  const sorted = [...SpecialPriceDataAreas].sort((first, second) => (first.DateFrom < second.DateFrom ? -1 : 1));
  const isInvalid = sorted.some(({ DateFrom, Dateto }, index) => !DateFrom || !Dateto || DateFrom > Dateto || DateFrom <= (sorted[index - 1]?.Dateto ?? ''));
  if (isInvalid) throw new Refusal(400, 'Date range is invalid');
}

function matchesFilter(record: Json, filter: string | null): boolean {
  if (!filter) return true;
  return filter.split(' and ').every((part) =>
    part
      .replace(/^\((.*)\)$/, '$1')
      .split(' or ')
      .some((condition) => {
        const [, name = '', value = ''] = /^(\w+) eq (.+)$/.exec(condition) ?? [];
        if (!(name in record)) throw new Refusal(400, `Property '${name}' is invalid`);
        return String(record[name]) === value.replace(/^'(.*)'$/, '$1').replaceAll("''", "'");
      }),
  );
}
