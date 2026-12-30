import { randomUUID } from 'node:crypto';
import { mapConcurrently } from '../concurrency.ts';
import { ConnectorError, ExitCode } from '../errors.ts';
import { HttpClient, HttpError, parseJson } from '../http.ts';
import type { Runtime } from '../runtime.ts';

const itemsPerPage = 100;
const parallelRequests = 4;

export interface Driver {
  id: string;
  name: string;
}

export interface DriverItem {
  id: string;
  driverId: string;
  value: string;
}

export interface NamedRuleDriver {
  id: string;
  driverId: string;
  name: string;
}

interface Period {
  validFrom: string | null;
  validTo: string | null;
}

export interface PriceList {
  id: string;
  pricingPolicyDriverItems: { driverItemId: string }[];
  prices: Period[];
}

export interface PriceAdjustment {
  id: string;
  driverItems: { driverItemId: string }[];
  prices: Period[];
}

export interface CustomerDeal {
  id: string;
  currencyThreeLetterCode: string;
  validFrom: string;
  validTo: string;
  driverItems: { driverItemId: string }[];
  quantityBreaks: { fromQuantity: number }[];
}

export interface PriceLookup {
  priceDrivers: { name: string; value: string }[];
  currencyThreeLetterCode: string;
  pricingDate: string;
  quantity: number;
}

export interface LookedUpPrice {
  amount: { amount: number } | null;
  pricingVersion: number;
}

export type SalesStep = 'ErpOrder' | 'Invoice';

export interface SalesLine {
  document: string;
  line: string;
  customer: string;
  product: string;
  documentDate: string;
  quantity: number;
  currencyThreeLetterCode: string;
  netPrice: number;
  drivers: { name: string; value: string }[];
  orderDate?: string;
  origin?: { step: SalesStep; document: string; line: string };
  creditedInvoice?: { document: string; line: string };
  isProduct: boolean;
}

export interface SalesReceipt {
  receivedCount: number;
  changedCount: number;
  tooOldCount: number;
}

interface Page<T> {
  items: T[];
  total: number;
}

function describeProblem(text: string): string | undefined {
  const problem = parseJson(text) as { title?: string; detail?: string; errors?: Record<string, string[]> } | string | undefined;
  if (typeof problem === 'string') return problem;
  const fields = Object.values(problem?.errors ?? {}).flat().join(' ');
  return problem?.detail ?? (fields || problem?.title);
}

export class GrulaClient {
  readonly #http: HttpClient;
  readonly #environmentId: string;
  readonly #headers: Record<string, string>;

  constructor(runtime: Runtime, url: string, token: string, environmentId: string) {
    this.#http = new HttpClient({ name: 'Grula', baseUrl: url, runtime, describeError: describeProblem });
    this.#environmentId = environmentId;
    this.#headers = { Authorization: `Bearer ${token}` };
  }

  async getPricingVersion(): Promise<number> {
    const { pricingVersion } = await this.#get<{ pricingVersion: number }>('/api/v1/pricing-version', { environmentId: this.#environmentId });
    return pricingVersion;
  }

  getDrivers(): Promise<Driver[]> {
    return this.#getAll('/api/v1/drivers', { environmentId: this.#environmentId });
  }

  getDriverItems(driverId: string): Promise<DriverItem[]> {
    return this.#getAll(`/api/v1/drivers/${driverId}/driver-items`, {});
  }

  getPriceListDrivers(): Promise<NamedRuleDriver[]> {
    return this.#getAll('/api/v1/pricing-policy-drivers', { environmentId: this.#environmentId });
  }

  getPriceLists(): Promise<PriceList[]> {
    return this.#getAll('/api/v1/pricing-policies', { environmentId: this.#environmentId });
  }

  getAdjustmentCategories(): Promise<{ id: string }[]> {
    return this.#getAll('/api/v1/price-adjustment-policy-categories', { environmentId: this.#environmentId });
  }

  getAdjustmentDrivers(categoryId: string): Promise<NamedRuleDriver[]> {
    return this.#getAll(`/api/v1/price-adjustment-policy-categories/${categoryId}/drivers`, {});
  }

  getAdjustments(categoryId: string): Promise<PriceAdjustment[]> {
    return this.#getAll('/api/v1/price-adjustment-policies', { priceAdjustmentPolicyCategoryId: categoryId });
  }

  async getCustomerDeals(): Promise<CustomerDeal[]> {
    const { enabled } = await this.#get<{ enabled: boolean }>('/api/v1/customer-deals/availability', { environmentId: this.#environmentId });
    return enabled ? this.#getAll('/api/v1/customer-deals', { environmentId: this.#environmentId }) : [];
  }

  async lookUpPrices(priceRequests: PriceLookup[]): Promise<(LookedUpPrice | null)[]> {
    return this.#send('POST', '/api/v1/prices', {}, { environmentId: this.#environmentId, priceRequests }, { 'X-Price-Copy': 'true' });
  }

  /** Lines Grula had of these documents before, and that aren't sent again, count as withdrawn. */
  async sendSalesLines(step: SalesStep, lines: SalesLine[], completeDocuments: string[]): Promise<SalesReceipt> {
    try {
      return await this.#send('POST', '/api/v1/sales-checks/sales-lines', {}, { environmentId: this.#environmentId, step, lines, completeDocuments });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        throw new ConnectorError(ExitCode.InvalidInput, 'Grula refused the sales lines. Sales checks are not switched on, or the Environment ID is wrong.');
      }

      throw error;
    }
  }

  async createDriverItems(driverItems: { driverId: string; name: string; value: string }[]): Promise<void> {
    await this.#send('POST', '/api/v1/driver-items/batch', {}, { driverItems }, { 'X-Idempotency-Key': randomUUID() });
  }

  async #getAll<T>(path: string, query: Record<string, string>): Promise<T[]> {
    const getPage = (pageIndex: number): Promise<Page<T>> =>
      this.#get(path, { ...query, pageIndex: String(pageIndex), itemsPerPage: String(itemsPerPage) });
    const firstPage = await getPage(1);
    const otherPages = Array.from({ length: Math.max(0, Math.ceil(firstPage.total / itemsPerPage) - 1) }, (_, index) => index + 2);
    const pages = await mapConcurrently(otherPages, parallelRequests, getPage);
    return [firstPage, ...pages].flatMap(({ items }) => items);
  }

  #get<T>(path: string, query: Record<string, string>): Promise<T> {
    return this.#send('GET', path, query);
  }

  async #send<T>(method: string, path: string, query: Record<string, string>, body?: unknown, headers?: Record<string, string>): Promise<T> {
    try {
      const response = await this.#http.send({ method, path, query, body, headers: { ...this.#headers, ...headers }, canRepeat: true });
      return (response.text ? JSON.parse(response.text) : undefined) as T;
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        throw new ConnectorError(ExitCode.InvalidInput, 'Grula did not accept GRULA_TOKEN. It may be revoked, expired or mistyped.');
      }

      if (error instanceof HttpError && error.status === 403) {
        throw new ConnectorError(ExitCode.InvalidInput, `Grula refused the request: ${error.reason} Check the Environment ID and the Role of the token's User.`);
      }

      throw error;
    }
  }
}
