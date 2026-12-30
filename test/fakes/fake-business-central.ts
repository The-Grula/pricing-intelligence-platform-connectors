import { FakeServer, type FakeRequest, type FakeResponse } from './fake-server.ts';

interface Line {
  priceList: string;
  line: number;
  source: string;
  sourceNo: string;
  item: string;
  itemDiscountGroup: string;
  hasVariant: boolean;
  currency: string;
  minQuantity: number;
  from: string;
  to: string;
  hasPrice: boolean;
  price: number;
  allowsDiscount: boolean;
  discountPercent: number;
  isOwn: boolean;
}

interface RecordRequest {
  fields: string[];
  filter: Record<string, string>;
  codes: string[];
  after: string;
  limit: number;
}

interface ChangeRequest {
  priceList: string;
  remove: number[];
  update: { line: number; from: string; to: string; price: number }[];
  add: { item: string; minQuantity: number; from: string; to: string; price: number }[];
}

export interface SalesLine {
  line: number;
  no: string;
  quantity: number;
  amount: number;
  isItem?: boolean;
  orderNo?: string;
  orderLine?: number;
}

export interface SalesRecord {
  number: string;
  day: string;
  changedAt: string;
  customer: string;
  lines: SalesLine[];
  orderNo?: string;
  orderDay?: string;
  orderFields?: Record<string, string>;
  creditedInvoice?: string;
}

interface SalesRequest {
  from: string;
  changedSince: string;
  after: string;
  limit: number;
  customerFields: string[];
  itemFields: string[];
  orderFields: string[];
}

const notFound: FakeResponse = { status: 404, body: { error: { code: 'BadRequest_NotFound', message: 'Not found' } } };

/** Answers like the extension of Business Central, and prices order lines like the "Price Calculation - V16" codeunit. */
export class FakeBusinessCentral {
  readonly server = new FakeServer((request) => this.#answer(request));
  readonly customers = new Map<string, { name: string; currency: string; priceGroup: string; discountGroup: string; fields: Record<string, string> }>();
  readonly items = new Map<string, { name: string; fields: Record<string, string> }>();
  readonly priceLists = new Map<string, { name: string; currency: string; isActive: boolean }>();
  lines: Line[] = [];
  /** Released ones only. */
  orders: SalesRecord[] = [];
  readonly invoices: SalesRecord[] = [];
  readonly creditMemos: SalesRecord[] = [];
  usesPriceLists = true;
  unitPriceDecimals = 5;

  addOtherPrice(line: Partial<Line> & { item: string; price: number }): void {
    this.lines.push({
      priceList: 'S00001',
      line: this.lines.length + 1,
      source: 'All Customers',
      sourceNo: '',
      itemDiscountGroup: '',
      hasVariant: false,
      currency: 'EUR',
      minQuantity: 0,
      from: '',
      to: '',
      hasPrice: true,
      allowsDiscount: true,
      discountPercent: 0,
      isOwn: false,
      ...line,
    });
  }

  addDiscount(discountPercent: number, line: Partial<Line> & { item: string }): void {
    this.addOtherPrice({ priceList: 'S00002', hasPrice: false, price: 0, discountPercent, ...line });
  }

  /** The lowest price of all sources after the discount, where a line in the currency of the order comes before one in the local currency. */
  orderPrice(customerNo: string, item: string, day: string, quantity: number): number {
    const { currency, priceGroup, discountGroup } = this.customers.get(customerNo) as { currency: string; priceGroup: string; discountGroup: string };
    const sources: Record<string, string> = { 'All Customers': '', Customer: customerNo, 'Customer Price Group': priceGroup, 'Customer Disc. Group': discountGroup };
    const matches = this.lines.filter(
      (line) =>
        line.item === item &&
        !line.hasVariant &&
        line.currency === currency &&
        line.minQuantity <= quantity &&
        (line.from === '' || line.from <= day) &&
        (line.to === '' || line.to >= day) &&
        line.sourceNo === sources[line.source],
    );
    const prices = matches.filter(({ hasPrice }) => hasPrice);
    const discount = Math.max(0, ...matches.map(({ discountPercent }) => discountPercent));
    return prices.length === 0 ? 777 : Math.min(...prices.map(({ price, allowsDiscount }) => (allowsDiscount ? price * (1 - discount / 100) : price)));
  }

  #answer({ path, query, headers, body }: FakeRequest): FakeResponse {
    if (headers.authorization !== `Basic ${Buffer.from('connector:key').toString('base64')}`) return { status: 401, body: { error: { message: 'Unauthorized' } } };
    const procedure = /^\/BC\/ODataV4\/(?:GrulaPriceCopy|GrulaSales)_(\w+)$/.exec(path)?.[1];
    if (!procedure || query.get('company') !== 'CRONUS') return notFound;
    const { request = '' } = body as { request?: string };

    try {
      return { body: { value: this.#run(procedure, request) } };
    } catch (error) {
      return { status: 400, body: { error: { code: 'Application_DialogException', message: (error as Error).message } } };
    }
  }

  #run(procedure: string, request: string): unknown {
    switch (procedure) {
      case 'ReadCompany':
        return JSON.stringify({ currency: 'EUR', usesPriceLists: this.usesPriceLists, unitPriceDecimals: this.unitPriceDecimals });
      case 'ReadCustomers':
        return this.#readRecords(this.customers, request);
      case 'ReadItems':
        return this.#readRecords(this.items, request);
      case 'ReadPriceLists':
        return JSON.stringify([...this.priceLists].filter(([, { isActive }]) => isActive).map(([code, { name }]) => ({ code, name })));
      case 'CreatePriceList': {
        const { code, name, currency } = JSON.parse(request) as { code: string; name: string; currency: string };
        if (code.length > 10) throw new Error('The code is too long.');
        this.priceLists.set(code, { name, currency, isActive: true });
        return code;
      }
      case 'ReadPrices': {
        const { priceList, after, limit } = JSON.parse(request) as { priceList: string; after: number; limit: number };
        const left = this.lines.filter((line) => line.priceList === priceList && line.line > after).sort((first, second) => first.line - second.line);
        return JSON.stringify({ records: left.slice(0, limit), hasMore: left.length >= limit });
      }
      case 'ChangePrices':
        this.#changePrices(JSON.parse(request) as ChangeRequest);
        return '';
      case 'IsPriceListInUse':
        return [...this.customers.values()].some(({ priceGroup }) => priceGroup === request);
      case 'RetirePriceList':
        this.#getActive(request).isActive = false;
        this.lines = this.lines.filter(({ priceList }) => priceList !== request);
        return '';
      case 'AssignPriceList': {
        const { customer, priceGroup } = JSON.parse(request) as { customer: string; priceGroup: string };
        const record = this.customers.get(customer);
        if (!record) throw new Error(`The Customer does not exist. ${customer}`);
        record.priceGroup = priceGroup;
        return '';
      }
      case 'ReadOtherPrices': {
        const { skip, limit } = JSON.parse(request) as { skip: number; limit: number };
        const others = this.lines.filter(({ source }) => source !== 'Customer Price Group').slice(skip);
        return JSON.stringify({ records: others.slice(0, limit), hasMore: others.length >= limit });
      }
      case 'ReadOrders':
        return this.#readSales(this.orders, request);
      case 'ReadInvoices':
        return this.#readSales(this.invoices, request);
      case 'ReadCreditMemos':
        return this.#readSales(this.creditMemos, request);
      case 'ReadInvoiceLines': {
        const { numbers } = JSON.parse(request) as { numbers: string[] };
        return JSON.stringify(this.invoices.filter(({ number }) => numbers.includes(number)).flatMap(({ number, lines }) => lines.map((line) => ({ invoice: number, ...line }))));
      }
      case 'FindDeletedOrders': {
        const { numbers } = JSON.parse(request) as { numbers: string[] };
        const deleted = numbers.filter((number) => !this.orders.some((order) => order.number === number));
        return JSON.stringify(deleted.map((number) => ({ number, isInvoiced: this.invoices.some(({ lines }) => lines.some(({ orderNo }) => orderNo === number)) })));
      }
      default:
        throw new Error(`${procedure} is not faked`);
    }
  }

  #readSales(records: SalesRecord[], request: string): string {
    const { from, changedSince, after, limit, customerFields, itemFields, orderFields } = JSON.parse(request) as SalesRequest;
    const pick = (fields: Record<string, string> | undefined, names: string[]): Record<string, string> => Object.fromEntries(names.map((name) => [name, fields?.[name] ?? '']));
    const left = records
      .filter(({ number, day, changedAt }) => number > after && day >= from && changedAt >= changedSince)
      .sort((first, second) => (first.number < second.number ? -1 : 1));
    const page = left.slice(0, limit).map((record) => ({
      orderNo: '',
      orderDay: '',
      creditedInvoice: '',
      ...record,
      currency: this.customers.get(record.customer)?.currency,
      customerFields: pick(this.customers.get(record.customer)?.fields, customerFields),
      orderFields: pick(record.orderFields, orderFields),
      lines: record.lines.map((line) => ({ isItem: true, orderNo: '', orderLine: 0, ...line, itemFields: pick(this.items.get(line.no)?.fields, itemFields) })),
    }));
    return JSON.stringify({ records: page, hasMore: left.length >= limit });
  }

  #getActive(code: string): { name: string; currency: string; isActive: boolean } {
    const priceList = this.priceLists.get(code);
    if (!priceList) throw new Error(`The Price List does not exist. ${code}`);
    return priceList;
  }

  #readRecords(records: Map<string, { fields: Record<string, string> }>, request: string): string {
    const { fields, filter, codes, after, limit } = JSON.parse(request) as RecordRequest;
    const left = [...records]
      .filter(([code, record]) => code > after && (codes.length === 0 || codes.includes(code)) && Object.entries(filter).every(([name, value]) => record.fields[name] === value))
      .sort(([first], [second]) => (first < second ? -1 : 1));
    const page = left.slice(0, limit).map(([code, record]) => {
      const values = fields.map((name) => {
        if (!(name in record.fields)) throw new Error(`The table has no field "${name}".`);
        return [name, record.fields[name]];
      });
      return { ...record, code, fields: Object.fromEntries(values) as Record<string, string> };
    });
    return JSON.stringify({ records: page, hasMore: left.length >= limit });
  }

  #changePrices({ priceList, remove, update, add }: ChangeRequest): void {
    const { currency } = this.#getActive(priceList);
    const find = (line: number): Line => {
      const found = this.lines.find((candidate) => candidate.priceList === priceList && candidate.line === line);
      if (!found) throw new Error(`The Price List Line does not exist. ${line}`);
      return found;
    };
    const removed = new Set(remove.map(find));
    this.lines = this.lines.filter((line) => !removed.has(line));
    for (const { line, from, to, price } of update) Object.assign(find(line), { from, to, price });
    let last = Math.max(0, ...this.lines.filter((line) => line.priceList === priceList).map(({ line }) => line));

    for (const row of add) {
      if (!this.items.has(row.item)) throw new Error(`The Item does not exist. ${row.item}`);
      last += 1;
      this.lines.push({
        ...row,
        priceList,
        line: last,
        source: 'Customer Price Group',
        sourceNo: priceList,
        itemDiscountGroup: '',
        hasVariant: false,
        currency,
        hasPrice: true,
        allowsDiscount: false,
        discountPercent: 0,
        isOwn: true,
      });
    }
  }
}
