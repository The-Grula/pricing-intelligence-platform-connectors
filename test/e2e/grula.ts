import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const apiUrl = process.env.GRULA_API_URL ?? '';
export const environmentId = process.env.GRULA_ENVIRONMENT_ID ?? '';
const tokenFile = process.env.GRULA_E2E_TOKEN_FILE ?? '';

const actions = {
  decreaseByPercent: '4CA1CD99-1115-47C7-9D20-019581B87CEB',
  decreaseByAmount: 'AA6E9B74-E15C-48EB-B9BB-019581B87CDC',
};

type Values = Record<string, string>;
type Period = [from: string, to: string | null, amount: number];

export function readToken(): string {
  return readFileSync(tokenFile, 'utf8').trim();
}

export async function callGrula<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(apiUrl + path, {
    method,
    headers: { Authorization: `Bearer ${readToken()}`, 'Content-Type': 'application/json', 'X-Idempotency-Key': randomUUID() },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path} answered ${response.status}: ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

export class GrulaSetup {
  readonly #items = new Map<string, string>();
  readonly #drivers = new Map<string, string>();
  readonly #listDrivers = new Map<string, string>();

  static async start(): Promise<GrulaSetup> {
    assert.match(apiUrl, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/, 'These tests change data. GRULA_API_URL must be a local API');
    assert.ok(tokenFile && environmentId, 'GRULA_E2E_TOKEN_FILE and GRULA_ENVIRONMENT_ID are needed');
    const { total } = await callGrula<{ total: number }>('GET', `/api/v1/drivers?environmentId=${environmentId}&pageIndex=1&itemsPerPage=1`);
    assert.equal(total, 0, 'The Environment must be empty');
    return new GrulaSetup();
  }

  async addDriver(name: string, values: string[], priceListName?: string): Promise<void> {
    const driverId = await callGrula<string>('POST', '/api/v1/drivers', { environmentId, name });
    this.#drivers.set(name, driverId);
    await this.addValues(name, values);

    if (priceListName !== undefined) {
      const id = await callGrula<string>('POST', '/api/v1/pricing-policy-drivers', { driverId, name: priceListName, order: this.#listDrivers.size + 1 });
      this.#listDrivers.set(name, id);
    }
  }

  async addValues(driver: string, values: string[]): Promise<void> {
    for (const value of values) {
      this.#items.set(`${driver}=${value}`, await callGrula('POST', '/api/v1/driver-items', { driverId: this.#drivers.get(driver), name: value, value }));
    }
  }

  async addPriceList(values: Values, currency: string, ...periods: Period[]): Promise<string> {
    return callGrula('POST', '/api/v1/pricing-policies', {
      environmentId,
      pricingPolicyDriverItems: Object.entries(values).map(([driver, value]) => ({
        pricingPolicyDriverId: this.#listDrivers.get(driver),
        driverItemId: this.#item(driver, value),
      })),
      pricingPolicyPrices: periods.map(([validFrom, validTo, amount]) => ({ amount: { amount, currencyThreeLetterCode: currency }, validFrom, validTo })),
    });
  }

  async addCategory(name: string, order: number, drivers: Values): Promise<Category> {
    const id = await callGrula<string>('POST', '/api/v1/price-adjustment-policy-categories', { environmentId, name, order, calculationBase: 'Sequential' });
    const driverIds: Values = {};

    for (const [index, [driver, alias]] of Object.entries(drivers).entries()) {
      driverIds[driver] = await callGrula('POST', `/api/v1/price-adjustment-policy-categories/${id}/drivers`, {
        priceAdjustmentPolicyCategoryId: id,
        driverId: this.#drivers.get(driver),
        name: alias,
        order: index + 1,
      });
    }

    return { id, driverIds, size: 0 };
  }

  async addDiscount(category: Category, values: Values, action: keyof typeof actions, ...periods: Period[]): Promise<string> {
    category.size += 1;
    return callGrula('POST', '/api/v1/price-adjustment-policies', {
      priceAdjustmentPolicyCategoryId: category.id,
      order: category.size,
      priceAdjustmentPolicyDriverItems: Object.entries(values).map(([driver, value]) => ({
        priceAdjustmentPolicyCategoryDriverId: category.driverIds[driver],
        driverItemId: this.#item(driver, value),
      })),
      priceAdjustmentPolicyPrices: periods.map(([validFrom, validTo, amount]) => ({ priceAdjustmentPolicyActionId: actions[action], amount, validFrom, validTo })),
    });
  }

  async addDeal(values: Values, currency: string, validFrom: string, validTo: string, breaks: Record<number, number>): Promise<string> {
    return callGrula('POST', '/api/v1/customer-deals', {
      environmentId,
      currencyThreeLetterCode: currency,
      validFrom,
      validTo,
      reason: 'End-to-end test',
      approvedBy: 'Test',
      driverItemIds: Object.entries(values).map(([driver, value]) => this.#item(driver, value)),
      quantityBreaks: Object.entries(breaks).map(([fromQuantity, netPrice]) => ({ fromQuantity: Number(fromQuantity), netPrice })),
    });
  }

  #item(driver: string, value: string): string {
    const id = this.#items.get(`${driver}=${value}`);
    assert.ok(id, `${driver} has no value ${value}`);
    return id;
  }
}

export interface Category {
  id: string;
  driverIds: Values;
  size: number;
}

export async function lookUp(priceDrivers: Values, currency: string, pricingDate: string, quantity: number): Promise<number | null> {
  const drivers = Object.entries(priceDrivers).map(([name, value]) => ({ name, value }));
  const { amount } = await callGrula<{ amount: { amount: number } | null }>('POST', '/api/v1/price', {
    environmentId,
    priceDrivers: drivers,
    currencyThreeLetterCode: currency,
    pricingDate,
    quantity,
  });
  return amount?.amount ?? null;
}
