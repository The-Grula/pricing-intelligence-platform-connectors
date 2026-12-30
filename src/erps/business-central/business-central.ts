import { chunk } from '../../concurrency.ts';
import { type BusinessCentralConfig, readSecret } from '../../config.ts';
import { addDays, type Day } from '../../days.ts';
import type { CompetingPrice, CopiedPriceList, CopiedPrices, Erp, ErpCustomer, ErpProduct, PriceChange, PriceRow, StoredPriceRow } from '../erp.ts';
import { ConnectorError, ExitCode, invalidInput } from '../../errors.ts';
import { HttpClient, HttpError, parseJson } from '../../http.ts';
import { isCopiedPriceListName } from '../../price-copy.ts';
import { BusinessCentralSales } from './business-central-sales.ts';
import type { Runtime } from '../../runtime.ts';
import { coversDay } from '../../timeline.ts';

const onlineUrl = 'https://api.businesscentral.dynamics.com';
const signInUrl = 'https://login.microsoftonline.com';
const recordsPerPage = 1000;
const codesPerRequest = 50;
const productsPerWrite = 200;
const earliestDay: Day = '0001-01-01';
const tokenReserveMilliseconds = 300_000;

interface Options {
  customerFilter: unknown;
  productFilter: unknown;
}

interface ServiceRecord {
  code: string;
  name: string;
  fields: Record<string, string>;
}

interface CustomerRecord extends ServiceRecord {
  currency: string;
  priceGroup: string;
  discountGroup: string;
}

interface LineRecord {
  line: number;
  item: string;
  minQuantity: number;
  from: string;
  to: string;
  price: number;
  isOwn: boolean;
}

interface OtherLine {
  priceList: string;
  source: string;
  sourceNo: string;
  /** Empty for a discount on an item discount group or, if that is empty too, on all items. */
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
}

interface OtherPrice {
  line: OtherLine;
  discount?: OtherLine;
  minQuantity: number;
  from: Day | null;
  to: Day | null;
  price: number;
}

interface Page<T> {
  records: T[];
  hasMore: boolean;
}

interface Company {
  currency: string;
  usesPriceLists: boolean;
  unitPriceDecimals: number;
}

function readFilter(filter: unknown, name: string): Record<string, string> {
  if (filter === undefined) return {};
  const isValid = typeof filter === 'object' && filter !== null && !Array.isArray(filter) && Object.values(filter).every((value) => typeof value === 'string');
  if (!isValid) throw invalidInput(`connector.json: "${name}.filter" must name fields and their filters, such as {"Customer Posting Group": "DOMESTIC"}.`);
  return filter as Record<string, string>;
}

/** Customer Price Group codes hold 10 characters. */
function toCode(name: string): string {
  return `G${name.slice(-8).toUpperCase()}`;
}

function toDay(text: string): Day | null {
  return text === '' ? null : text;
}

function overlaps(first: { from: Day | null; to: Day | null }, second: { from: Day | null; to: Day | null }): boolean {
  return (first.from === null || second.to === null || first.from <= second.to) && (second.from === null || first.to === null || second.from <= first.to);
}

export class BusinessCentral implements Erp {
  readonly name = 'Business Central';
  readonly identity: string;
  readonly sales = new BusinessCentralSales(async (procedure, request) => JSON.parse(await this.#send(`GrulaSales_${procedure}`, JSON.stringify(request), true)));
  readonly #config: BusinessCentralConfig;
  readonly #options: Options;
  readonly #runtime: Runtime;
  readonly #http: HttpClient;
  readonly #service: string;
  #token: { header: string; expiresAt: number } | undefined;
  #company: Promise<Company> | undefined;
  #priceDecimals = 5;
  readonly #discountGroups = new Map<string, string>();

  constructor(runtime: Runtime, config: BusinessCentralConfig, options: Options) {
    const { url, tenantId, environment, company } = config;
    this.#runtime = runtime;
    this.#config = config;
    this.#options = options;
    this.#service = url ? '/ODataV4' : `/v2.0/${tenantId}/${encodeURIComponent(environment as string)}/ODataV4`;
    this.identity = `Business Central ${url ?? `${tenantId} ${environment}`} ${company}`;
    this.#http = new HttpClient({
      name: 'Business Central',
      baseUrl: url ?? onlineUrl,
      runtime,
      describeError: (text) => (parseJson(text) as { error?: { message?: string } } | undefined)?.error?.message,
    });
    readSecret(runtime.env, url ? 'BC_USER' : 'BC_CLIENT_ID');
    readSecret(runtime.env, url ? 'BC_PASSWORD' : 'BC_CLIENT_SECRET');
  }

  async findProblems(): Promise<string[]> {
    const { usesPriceLists } = await this.#getCompany();
    return usesPriceLists ? [] : ['Business Central still uses its old prices. Turn on "New sales pricing experience" in Feature Management.'];
  }

  async findWarnings(): Promise<string[]> {
    return [];
  }

  async readCustomers(fields: string[], ids?: string[]): Promise<ErpCustomer[]> {
    const records = await this.#readRecords<CustomerRecord>('ReadCustomers', fields, ids ? {} : readFilter(this.#options.customerFilter, 'customers'), ids);
    for (const { code, discountGroup } of records) this.#discountGroups.set(code, discountGroup);
    return records.map(({ code, name, currency, priceGroup, fields: values }) => ({
      id: code,
      code,
      name,
      fields: values,
      currency,
      priceList: priceGroup === '' ? null : priceGroup,
    }));
  }

  async readProducts(fields: string[]): Promise<ErpProduct[]> {
    const records = await this.#readRecords<ServiceRecord>('ReadItems', fields, readFilter(this.#options.productFilter, 'products'));
    return records.map(({ code, name, fields: values }) => ({ id: code, code, name, fields: values }));
  }

  findUnsupported(rows: PriceRow[]): string | undefined {
    const uneven = rows.find(({ price }) => Math.abs(price - Number(price.toFixed(this.#priceDecimals))) > 1e-9);
    if (uneven) return `Business Central keeps ${this.#priceDecimals} decimals, but the price is ${uneven.price}. Change "Unit-Amount Rounding Precision" in General Ledger Setup.`;
    const rising = rows.find((row) => rows.some((other) => other.minQuantity < row.minQuantity && other.price < row.price && overlaps(row, other)));
    return rising && `the price rises to ${rising.price} from ${rising.minQuantity} pieces on, but Business Central always takes the lowest price`;
  }

  async readCopiedPriceLists(): Promise<CopiedPriceList[]> {
    const priceLists = await this.#call<{ code: string; name: string }[]>('ReadPriceLists', undefined, true);
    return priceLists.filter(({ code, name }) => isCopiedPriceListName(name) && toCode(name) === code).map(({ code, name }) => ({ id: code, name }));
  }

  async createPriceList(name: string, currency: string): Promise<string> {
    const code = toCode(name);
    await this.#callForText('CreatePriceList', { code, name, currency }, true);
    return code;
  }

  async readPrices(priceListId: string): Promise<Map<string, StoredPriceRow[]>> {
    const rows: (StoredPriceRow & { item: string })[] = [];

    for (let after = 0; ; ) {
      const { records, hasMore } = await this.#call<Page<LineRecord>>('ReadPrices', { priceList: priceListId, after, limit: recordsPerPage }, true);
      rows.push(
        ...records.map(({ line, item, minQuantity, from, to, price, isOwn }) => ({
          id: String(line),
          item,
          minQuantity,
          from: toDay(from),
          to: toDay(to),
          price,
          ...(!isOwn && { isForeign: true as const }),
        })),
      );
      if (!hasMore) return Map.groupBy(rows, ({ item }) => item);
      after = (records.at(-1) as LineRecord).line;
    }
  }

  async changePrices(changesByPriceList: ReadonlyMap<string, PriceChange[]>): Promise<void> {
    const toPrice = ({ from, to, price }: PriceRow): Record<string, unknown> => ({ from: from ?? '', to: to ?? '', price });

    for (const [priceList, changes] of changesByPriceList) {
      for (const part of chunk(changes, productsPerWrite)) {
        const body = {
          priceList,
          remove: part.flatMap(({ remove }) => remove.map(({ id }) => Number(id))),
          update: part.flatMap(({ update }) => update.map((row) => ({ line: Number(row.id), ...toPrice(row) }))),
          add: part.flatMap(({ productId, add }) => add.map((row) => ({ item: productId, minQuantity: row.minQuantity, ...toPrice(row) }))),
        };
        await this.#callForText('ChangePrices', body, false);
      }
    }
  }

  async isPriceListInUse(priceListId: string): Promise<boolean> {
    return (await this.#send<boolean>('GrulaPriceCopy_IsPriceListInUse', priceListId, true)) === true;
  }

  async retirePriceList(priceListId: string): Promise<void> {
    await this.#send('GrulaPriceCopy_RetirePriceList', priceListId, true);
  }

  async assignPriceList(customerId: string, priceListId: string | null): Promise<void> {
    await this.#callForText('AssignPriceList', { customer: customerId, priceGroup: priceListId ?? '' }, true);
  }

  async findCompetingPrices(customers: ErpCustomer[], copiedPrices: CopiedPrices): Promise<CompetingPrice[]> {
    const lines: OtherLine[] = [];

    for (let hasMore = true; hasMore; ) {
      const page = await this.#call<Page<OtherLine>>('ReadOtherPrices', { skip: lines.length, limit: recordsPerPage }, true);
      lines.push(...page.records);
      hasMore = page.hasMore;
    }

    const pricesByLine = findOtherPrices(lines);

    return customers.flatMap(({ id, currency }) => {
      const isForCustomer = ({ source, sourceNo }: OtherLine): boolean =>
        source === 'Customer' ? sourceNo === id : source !== 'Customer Disc. Group' || sourceNo === this.#discountGroups.get(id);

      return pricesByLine.flatMap(({ line, prices }) => {
        const rows = copiedPrices.get(id)?.get(line.item);
        if (!rows || !isForCustomer(line)) return [];
        const lower = prices.find((other) => (!other.discount || isForCustomer(other.discount)) && isLower(other, currency, rows));
        return lower ? [{ customerId: id, product: line.item, description: describeOtherPrice(lower) }] : [];
      });
    });
  }

  async #readRecords<T extends ServiceRecord>(procedure: string, fields: string[], filter: Record<string, string>, codes?: string[]): Promise<T[]> {
    const found: T[] = [];

    for (const part of codes ? chunk(codes, codesPerRequest) : [[]]) {
      for (let after = ''; ; ) {
        const { records, hasMore } = await this.#call<Page<T>>(procedure, { fields: [...new Set(fields)], filter, codes: part, after, limit: recordsPerPage }, true);
        found.push(...records);
        if (!hasMore) break;
        after = (records.at(-1) as T).code;
      }
    }

    return found;
  }

  #getCompany(): Promise<Company> {
    this.#company ??= this.#readCompany();
    return this.#company;
  }

  async #readCompany(): Promise<Company> {
    const company = await this.#call<Company>('ReadCompany', undefined, true);
    this.#priceDecimals = company.unitPriceDecimals;
    return company;
  }

  async #call<T>(procedure: string, request: unknown, canRepeat: boolean): Promise<T> {
    return JSON.parse(await this.#callForText(procedure, request, canRepeat)) as T;
  }

  #callForText(procedure: string, request: unknown, canRepeat: boolean): Promise<string> {
    return this.#send(`GrulaPriceCopy_${procedure}`, request === undefined ? undefined : JSON.stringify(request), canRepeat);
  }

  async #send<T>(action: string, request: string | undefined, canRepeat: boolean): Promise<T> {
    try {
      const { text } = await this.#http.send({
        method: 'POST',
        path: `${this.#service}/${action}`,
        query: { company: this.#config.company },
        headers: { Authorization: await this.#getAuthorization() },
        body: request === undefined ? {} : { request },
        canRepeat,
      });
      return (JSON.parse(text) as { value: T }).value;
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        throw new ConnectorError(ExitCode.InvalidInput, `Business Central did not accept the ${this.#config.url ? 'user or password' : 'app registration'}. See the setup guide.`);
      }

      if (error instanceof HttpError && error.status === 404) {
        throw invalidInput(`Business Central doesn't know the web service ${action.split('_')[0]} or the company "${this.#config.company}". Is the extension "Grula Price Copy" installed?`);
      }

      throw error;
    }
  }

  async #getAuthorization(): Promise<string> {
    const { env } = this.#runtime;

    if (this.#config.url) {
      return `Basic ${Buffer.from(`${readSecret(env, 'BC_USER')}:${readSecret(env, 'BC_PASSWORD')}`).toString('base64')}`;
    }

    const now = this.#runtime.now().getTime();
    if (this.#token && this.#token.expiresAt > now) return this.#token.header;
    const signIn = new HttpClient({
      name: 'Microsoft sign-in',
      baseUrl: signInUrl,
      runtime: this.#runtime,
      describeError: (text) => (parseJson(text) as { error_description?: string } | undefined)?.error_description?.split('\r\n')[0],
    });
    const { text } = await signIn.send({
      method: 'POST',
      path: `/${this.#config.tenantId}/oauth2/v2.0/token`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: readSecret(env, 'BC_CLIENT_ID'),
        client_secret: readSecret(env, 'BC_CLIENT_SECRET'),
        scope: `${onlineUrl}/.default`,
      }).toString(),
      canRepeat: true,
    });
    const { access_token: token, expires_in: seconds } = JSON.parse(text) as { access_token: string; expires_in: number };
    this.#token = { header: `Bearer ${token}`, expiresAt: now + seconds * 1000 - tokenReserveMilliseconds };
    return this.#token.header;
  }
}

/** Each price as it is, and with every discount that can apply to it. */
function findOtherPrices(lines: OtherLine[]): { line: OtherLine; prices: OtherPrice[] }[] {
  const discounts = lines.filter(({ discountPercent }) => discountPercent > 0);
  const toKey = (item: string, itemDiscountGroup: string): string => (item === '' ? `group ${itemDiscountGroup}` : `item ${item}`);
  const discountsByKey = Map.groupBy(discounts, ({ item, itemDiscountGroup }) => toKey(item, itemDiscountGroup));
  const findDiscounts = ({ item, itemDiscountGroup }: OtherLine): OtherLine[] =>
    [...new Set([toKey(item, ''), toKey('', itemDiscountGroup), toKey('', '')])].flatMap((key) => discountsByKey.get(key) ?? []);

  return lines
    .filter(({ hasPrice }) => hasPrice)
    .map((line) => {
      const price: OtherPrice = { line, minQuantity: line.minQuantity, from: toDay(line.from), to: toDay(line.to), price: line.price };
      const discounted = (line.allowsDiscount ? findDiscounts(line) : [])
        .filter((discount) => overlaps(price, { from: toDay(discount.from), to: toDay(discount.to) }))
        .map((discount) => ({
          line,
          discount,
          minQuantity: Math.max(line.minQuantity, discount.minQuantity),
          from: toDay([line.from, discount.from].sort()[1] as string),
          to: toDay([line.to, discount.to].filter((to) => to !== '').sort()[0] ?? ''),
          price: line.price * (1 - discount.discountPercent / 100),
        }));
      return { line, prices: [price, ...discounted] };
    });
}

function describeOtherPrice({ line, discount, minQuantity, from, to }: OtherPrice): string {
  const { priceList, price, source, sourceNo, hasVariant } = line;
  const origin = source === 'All Customers' || source === 'Customer' ? '' : ` for ${source.toLowerCase()} ${sourceNo}`;
  const details = [
    `price list ${priceList} has the price ${price}${origin}`,
    discount && `less the discount of ${discount.discountPercent}% in price list ${discount.priceList}`,
    hasVariant && 'for a variant',
    minQuantity > 0 && `from ${minQuantity} pieces on`,
    from !== null && `since ${from}`,
    to !== null && `until ${to}`,
  ];
  return details.filter(Boolean).join(' ');
}

/**
 * A price for a variant wins even when it is higher. Otherwise the lowest price wins, so it is enough to compare at the
 * quantity where the other price starts, on every day one of the prices changes.
 */
function isLower(other: OtherPrice, currency: string, rows: PriceRow[]): boolean {
  if (other.line.hasVariant) return rows.some((row) => overlaps(row, other));
  if (other.line.currency !== currency) return false;
  const days = [other.from ?? earliestDay, ...rows.flatMap(({ from, to }) => [from ?? earliestDay, ...(to === null ? [] : [addDays(to, 1)])])];

  return days
    .filter((day) => coversDay([other], day))
    .some((day) => {
      const reached = rows.filter((row) => row.minQuantity <= other.minQuantity && coversDay([row], day));
      const highest = Math.max(...reached.map(({ minQuantity }) => minQuantity));
      return reached.some(({ minQuantity, price }) => minQuantity === highest && price > other.price);
    });
}
