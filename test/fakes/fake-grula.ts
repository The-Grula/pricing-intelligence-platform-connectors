import { FakeServer, type FakeRequest, type FakeResponse } from './fake-server.ts';

export const environmentId = '11111111-1111-4111-8111-111111111111';

interface Rule {
  values: Record<string, string>;
  from: string;
  to: string | null;
}

interface Price extends Rule {
  amount: number;
  currency: string;
}

interface Deal extends Rule {
  to: string;
  currency: string;
  breaks: Record<number, number>;
}

export interface SentLine {
  document: string;
  line: string;
  documentDate: string;
  quantity: number;
  netPrice: number;
  drivers: { name: string; value: string }[];
  isProduct: boolean;
  orderDate?: string;
  origin?: { step: string; document: string; line: string };
  creditedInvoice?: { document: string; line: string };
}

interface SalesBody {
  step: string;
  lines: SentLine[];
  completeDocuments: string[];
}

interface LookupBody {
  priceRequests: { priceDrivers: { name: string; value: string }[]; currencyThreeLetterCode: string; pricingDate: string; quantity: number }[];
}

/** A small Grula: the price list with most matching drivers wins, then discounts, and a Customer Deal replaces both. */
export class FakeGrula {
  readonly server = new FakeServer((request) => this.#answer(request));
  readonly drivers: Record<string, string[]> = {};
  readonly prices: Price[] = [];
  readonly discounts: (Rule & { percent: number })[] = [];
  readonly deals: Deal[] = [];
  readonly names: Record<string, string> = {};
  readonly brokenValues = new Set<string>();
  readonly staleAnswers = new Map<string, number>();
  /** The lines Grula has now, by step, document and line. */
  readonly salesLines = new Map<string, SentLine>();
  hasSalesChecks = true;
  pricingVersion = 1;
  onLookup: (() => void) | undefined;

  #items(): { id: string; driverId: string; name: string; value: string }[] {
    return Object.entries(this.drivers).flatMap(([driver, values]) => values.map((value) => ({ id: `${driver}=${value}`, driverId: driver, name: value, value })));
  }

  #answer({ method, path, query, body }: FakeRequest): FakeResponse {
    const page = (items: unknown[]): FakeResponse => {
      const size = Number(query.get('itemsPerPage'));
      const start = (Number(query.get('pageIndex')) - 1) * size;
      return { body: { items: items.slice(start, start + size), total: items.length } };
    };
    const toItems = (values: Record<string, string>): { driverItemId: string }[] =>
      Object.entries(values).map(([driver, value]) => ({ driverItemId: `${driver}=${value}` }));
    const driverId = /^\/api\/v1\/drivers\/(.+)\/driver-items$/.exec(path)?.[1];
    if (driverId) return page(this.#items().filter((item) => item.driverId === driverId));

    switch (`${method} ${path}`) {
      case 'GET /api/v1/pricing-version':
        return { body: { pricingVersion: this.pricingVersion } };
      case 'GET /api/v1/drivers':
        return page(Object.keys(this.drivers).map((name) => ({ id: name, name })));
      case 'GET /api/v1/pricing-policy-drivers':
        return page(Object.entries(this.names).map(([driver, name]) => ({ id: `list-${driver}`, driverId: driver, name })));
      case 'GET /api/v1/pricing-policies':
        return page(this.prices.map(({ values, from, to }, index) => ({ id: String(index), pricingPolicyDriverItems: toItems(values), prices: [{ validFrom: from, validTo: to }] })));
      case 'GET /api/v1/price-adjustment-policy-categories':
        return page([{ id: 'discounts' }]);
      case 'GET /api/v1/price-adjustment-policy-categories/discounts/drivers':
        return page([]);
      case 'GET /api/v1/price-adjustment-policies':
        return page(this.discounts.map(({ values, from, to }, index) => ({ id: String(index), driverItems: toItems(values), prices: [{ validFrom: from, validTo: to }] })));
      case 'GET /api/v1/customer-deals/availability':
        return { body: { enabled: true } };
      case 'GET /api/v1/customer-deals':
        return page(
          this.deals.map(({ values, from, to, currency, breaks }, index) => ({
            id: String(index),
            currencyThreeLetterCode: currency,
            validFrom: from,
            validTo: to,
            driverItems: toItems(values),
            quantityBreaks: Object.entries(breaks).map(([quantity, netPrice]) => ({ fromQuantity: Number(quantity), netPrice })),
          })),
        );
      case 'POST /api/v1/driver-items/batch':
        for (const { driverId: driver, value } of (body as { driverItems: { driverId: string; value: string }[] }).driverItems) this.drivers[driver]?.push(value);
        return {};
      case 'POST /api/v1/sales-checks/sales-lines':
        return this.hasSalesChecks ? this.#receive(body as SalesBody) : { status: 404 };
      case 'POST /api/v1/prices':
        return this.#lookUp(body as LookupBody);
      default:
        return { status: 404, body: { title: `${method} ${path} is not faked` } };
    }
  }

  #receive({ step, lines, completeDocuments }: SalesBody): FakeResponse {
    if (lines.length > 1000 || completeDocuments.length > 1000) return { status: 400, body: { detail: 'Too many' } };
    const toKey = ({ document, line }: SentLine): string => `${step} ${document} ${line}`;
    const sent = new Set(lines.map(toKey));
    const withdrawn = [...this.salesLines].filter(([key, line]) => key.startsWith(`${step} `) && completeDocuments.includes(line.document) && !sent.has(key));
    const changed = lines.filter((line) => JSON.stringify(this.salesLines.get(toKey(line))) !== JSON.stringify(line));
    for (const [key] of withdrawn) this.salesLines.delete(key);
    for (const line of changed) this.salesLines.set(toKey(line), line);
    return { body: { receivedCount: lines.length, changedCount: changed.length + withdrawn.length, tooOldCount: 0 } };
  }

  #lookUp({ priceRequests }: LookupBody): FakeResponse {
    if (priceRequests.length > 100) return { status: 400, body: { detail: 'Too many' } };
    const requests = priceRequests.map((request) => {
      const known = new Map(request.priceDrivers.map(({ name, value }) => [Object.keys(this.names).find((driver) => this.names[driver] === name) ?? name, value]));
      const isCached = [...known.keys()].every((name) => name in this.drivers);
      const stale = isCached ? [...known.values()].map((value) => this.staleAnswers.get(value)).find((amount) => amount !== undefined) : undefined;
      return { ...request, known, stale };
    });

    if (requests.some(({ known, stale }) => stale === undefined && [...known.values()].some((value) => this.brokenValues.has(value)))) {
      return { status: 500, body: { title: 'An unexpected error occurred.' } };
    }

    const answers = requests.map(({ known, stale, currencyThreeLetterCode, pricingDate, quantity }) => {
      if (stale !== undefined) return { amount: { amount: stale }, pricingVersion: this.pricingVersion - 1 };
      const amount = this.price(Object.fromEntries(known), currencyThreeLetterCode, pricingDate, quantity);
      return { amount: amount === null ? null : { amount }, pricingVersion: this.pricingVersion };
    });
    this.onLookup?.();
    return { body: answers };
  }

  price(values: Record<string, string>, currency: string, date: string, quantity: number): number | null {
    const applies = (rule: Rule): boolean => Object.entries(rule.values).every(([driver, value]) => values[driver]?.toLowerCase() === value.toLowerCase());
    const isValid = ({ from, to }: Rule): boolean => from <= date && (to === null || date < to);
    const deal = this.deals.find((candidate) => applies(candidate) && candidate.currency === currency && candidate.from <= date.slice(0, 10) && candidate.to >= date.slice(0, 10));
    const reached = Object.entries(deal?.breaks ?? {}).filter(([from]) => Number(from) <= quantity).at(-1);
    if (reached) return reached[1];
    const matches = this.prices.filter(applies).sort((first, second) => Object.keys(second.values).length - Object.keys(first.values).length);
    const best = matches[0];
    const price = matches.find((candidate) => candidate.currency === currency && isValid(candidate) && Object.keys(candidate.values).length === Object.keys(best?.values ?? {}).length);
    if (!price) return null;
    const amount = this.discounts.filter((rule) => applies(rule) && isValid(rule)).reduce((left, { percent }) => left * (1 - percent / 100), price.amount);
    return Math.round(amount * 100) / 100;
  }
}
