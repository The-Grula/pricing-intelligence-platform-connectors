import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import type { Day } from '../../../src/days.ts';
import type { GrulaSetup } from '../grula.ts';
import { ConnectorFolder } from '../run-connector.ts';
import { askGrula, countries, type Customer, customers, dealEnd, discountDay, inDays, priceDay, type Product, products, setUpRules, timeZone, today } from '../scenario.ts';

const url = process.env.BC_URL ?? 'http://127.0.0.1:7048/BC';
const apiUrl = process.env.BC_API_URL ?? `${url}/api/v2.0`;
const companyName = process.env.BC_COMPANY ?? 'CRONUS International Ltd.';
const user = process.env.BC_USER ?? '';
const password = process.env.BC_PASSWORD ?? '';
const prefix = `E${Date.now().toString(36)}-`.toUpperCase();
const connectorUser = `${prefix}USER`;
const connectorPassword = `Grula-${randomUUID()}`;
const ownPrice = 777;
let company = '';
let ownCurrency = '';
const config = {
  erp: { type: 'businessCentral', url, company: companyName },
  timeZone,
  customers: { filter: { 'No.': `${prefix}*` } },
  products: { filter: { 'No.': `${prefix}*` } },
  drivers: { Product: { product: 'No.' }, Client: { customer: 'No.' }, Country: { customer: 'Country/Region Code' } },
};
let grula: GrulaSetup;
let connector: ConnectorFolder;

const foreignCurrency = (): string => (ownCurrency === 'EUR' ? 'USD' : 'EUR');
const currencyOf = (customer: Customer): string => (customer === 'C5' ? foreignCurrency() : ownCurrency);

async function send<T>(method: string, address: string, body?: unknown): Promise<T> {
  const response = await fetch(address, {
    method,
    headers: { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`, 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${address} answered ${response.status}: ${text.slice(0, 500)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

const create = <T>(entity: string, values: Record<string, unknown>): Promise<T> => send('POST', `${apiUrl}/companies(${company})/${entity}`, values);

async function callCodeunit(name: string, parameters: Record<string, unknown> = {}): Promise<string | undefined> {
  const answer = await send<{ value: string } | undefined>('POST', `${url}/ODataV4/${name}?company=${encodeURIComponent(companyName)}`, parameters);
  return answer?.value;
}

function callService(procedure: string, request?: unknown): Promise<string | undefined> {
  return callCodeunit(`GrulaPriceCopy_${procedure}`, request === undefined ? {} : { request: typeof request === 'string' ? request : JSON.stringify(request) });
}

async function readService<T>(procedure: string, request?: unknown): Promise<T> {
  return JSON.parse((await callService(procedure, request)) as string) as T;
}

async function readPriceGroup(customer: Customer): Promise<string> {
  const { records } = await readService<{ records: { code: string; priceGroup: string }[] }>('ReadCustomers', {
    codes: [prefix + customer],
    fields: [],
    filter: {},
    after: '',
    limit: 10,
  });
  const record = records.find(({ code }) => code === prefix + customer);
  assert.ok(record);
  return record.priceGroup;
}

interface OrderLine {
  product: Product;
  quantity: number;
  unit?: string;
}

async function orderPrices(customer: Customer, day: Day, lines: OrderLine[]): Promise<number[]> {
  const entered = await enterOrder(customer, day, lines);
  assert.ok(entered.every(({ discount }) => discount === 0), JSON.stringify(entered));
  return entered.map(({ price }) => price);
}

async function enterOrder(customer: Customer, day: Day, lines: OrderLine[]): Promise<{ price: number; discount: number }[]> {
  const request = {
    customer: prefix + customer,
    day,
    lines: lines.map(({ product, quantity, unit }) => ({ item: prefix + product, quantity, unit: unit ?? '' })),
  };
  return JSON.parse((await callCodeunit('GrulaTestSetup_EnterOrder', { request: JSON.stringify(request) })) as string) as { price: number; discount: number }[];
}

async function compareOrdersWithGrula(chosen: readonly Customer[], days: Day[]): Promise<number> {
  const lines = products.flatMap((product) => [1, 9, 10, 99, 100].map((quantity) => ({ product, quantity })));
  let compared = 0;

  for (const customer of chosen) {
    for (const day of days) {
      const expected = await Promise.all(lines.map(({ product, quantity }) => askGrula(prefix, customer, product, currencyOf(customer), day, quantity)));
      const actual = await orderPrices(customer, day, lines);
      lines.forEach(({ product, quantity }, index) => {
        if (expected[index] === null) return;
        assert.equal(actual[index], expected[index], `${customer} ${product} × ${quantity} on ${day}`);
        compared += 1;
      });
    }
  }

  return compared;
}

before(async () => {
  assert.match(url, /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//, 'These tests change data. BC_URL must be a local Business Central');
  assert.ok(user && password, 'BC_USER and BC_PASSWORD are needed. See test/e2e/README.md');
  const { value } = await send<{ value: { id: string; name: string }[] }>('GET', `${apiUrl}/companies`);
  company = value.find(({ name }) => name === companyName)?.id ?? '';
  assert.ok(company, `There is no company ${companyName}`);
  await callCodeunit('GrulaTestSetup_EnablePriceLists');
  await callCodeunit('GrulaTestSetup_CreateConnectorUser', { userName: connectorUser, password: connectorPassword });
  ownCurrency = (await readService<{ currency: string }>('ReadCompany')).currency;

  for (const { code } of await readService<{ code: string }[]>('ReadPriceLists')) await callService('RetirePriceList', code);

  for (const customer of customers) {
    await create('customers', {
      number: prefix + customer,
      displayName: `Dealer ${customer}`,
      country: countries[customer],
      ...(customer === 'C5' && { currencyCode: foreignCurrency() }),
    });
    await callCodeunit('GrulaTestSetup_PrepareCustomer', { customerNo: prefix + customer });
  }

  for (const product of products) {
    await create('items', { number: prefix + product, displayName: `Part ${product}`, type: 'Inventory', unitPrice: ownPrice });
    await callCodeunit('GrulaTestSetup_PrepareItem', { itemNo: prefix + product });
  }

  grula = await setUpRules(currencyOf, prefix);
  connector = new ConnectorFolder(config, { BC_USER: connectorUser, BC_PASSWORD: connectorPassword });
});

test('checks both systems', async () => {
  const result = await connector.run('check');
  assert.equal(result.exitCode, 0, result.error);
  assert.match(result.output, /5 customers and 6 products/);
});

test('copies prices without touching customers', async () => {
  const result = await connector.run('copy');
  assert.equal(result.exitCode, 0, result.error);
  assert.equal(await readPriceGroup('C1'), '');
  assert.deepEqual(await orderPrices('C1', today, [{ product: 'P1', quantity: 1 }]), [ownPrice]);
  const again = await connector.run('copy');
  assert.equal(again.exitCode, 0, again.error);
  assert.ok(connector.report.priceLists.every(({ changedProducts, isNew }) => changedProducts === 0 && !isNew), JSON.stringify(connector.report.priceLists));
});

test('refuses customers for whom Business Central has a cheaper price', async () => {
  await callCodeunit('GrulaTestSetup_AddForAllCustomers', { itemNo: `${prefix}P3`, price: 35, discountPercent: 0, includesVat: false });
  const chosen = ['--customer', `${prefix}C1`, '--customer', `${prefix}C3`];
  const result = await connector.run('switch-over', ...chosen);
  assert.equal(result.exitCode, 0, result.error);
  assert.match(result.output, new RegExp(`${prefix}C3: ${prefix}P3 has a Competing Price: price list S\\S+ has the price 35`), result.output);
  assert.doesNotMatch(result.output, new RegExp(`${prefix}C1: .*Competing Price`), 'C1 pays 27, which is lower');

  const name = connector.report.priceLists.find(({ customers: codes }) => codes.includes(`${prefix}C3`))?.name ?? '';
  await callService('AssignPriceList', { customer: `${prefix}C3`, priceGroup: `G${name.slice(-8).toUpperCase()}` });
  assert.deepEqual(await orderPrices('C3', today, [{ product: 'P3', quantity: 1 }]), [35], 'Business Central takes the lowest price');
  await callService('AssignPriceList', { customer: `${prefix}C3`, priceGroup: '' });
  await callCodeunit('GrulaTestSetup_RemoveForAllCustomers', { itemNo: `${prefix}P3` });
});

test('compares prices that include VAT by their net price', async () => {
  await callCodeunit('GrulaTestSetup_AddForAllCustomers', { itemNo: `${prefix}P3`, price: 45, discountPercent: 0, includesVat: true });
  const chosen = ['--customer', `${prefix}C1`, '--customer', `${prefix}C3`];
  const result = await connector.run('switch-over', ...chosen);
  assert.match(result.output, new RegExp(`${prefix}C3: ${prefix}P3 has a Competing Price: price list S\\S+ has the price 36`), result.output);
  assert.doesNotMatch(result.output, new RegExp(`${prefix}C1: .*Competing Price`));
  assert.deepEqual(await orderPrices('C3', today, [{ product: 'P3', quantity: 1 }]), [36]);
  await callCodeunit('GrulaTestSetup_RemoveForAllCustomers', { itemNo: `${prefix}P3` });
});

test('switches customers over, and orders then cost what Grula says', async () => {
  const result = await connector.run('switch-over', '--all', '--yes');
  assert.equal(result.exitCode, 0, result.error);
  assert.match(result.output, /Switched over \(5\)/);
  const compared = await compareOrdersWithGrula(customers, [today, inDays(16), discountDay, dealEnd, inDays(21), inDays(29), priceDay, inDays(80)]);
  assert.ok(compared > 500, `only ${compared} prices were compared`);
});

test('gives no discount on top of a copied price', async () => {
  await callCodeunit('GrulaTestSetup_AddForAllCustomers', { itemNo: `${prefix}P3`, price: 0, discountPercent: 10, includesVat: false });
  await callCodeunit('GrulaTestSetup_AddForAllCustomers', { itemNo: `${prefix}P4`, price: 0, discountPercent: 10, includesVat: false });
  const lines = [{ product: 'P3', quantity: 1 }, { product: 'P4', quantity: 1 }] as const;
  assert.deepEqual(await enterOrder('C3', today, [...lines]), [{ price: 40, discount: 0 }, { price: ownPrice, discount: 10 }], 'P4 has no copied price');
  await callCodeunit('GrulaTestSetup_RemoveForAllCustomers', { itemNo: `${prefix}P3` });
  await callCodeunit('GrulaTestSetup_RemoveForAllCustomers', { itemNo: `${prefix}P4` });
});

test('reports a price that is lower only after a line discount', async () => {
  await callCodeunit('GrulaTestSetup_AddForAllCustomers', { itemNo: `${prefix}P3`, price: 42, discountPercent: 0, includesVat: false });
  const findCompeting = async (): Promise<string[]> => {
    const result = await connector.run('preview');
    assert.equal(result.exitCode, 0, result.error);
    return connector.report.competing.map(({ customer }) => customer);
  };
  assert.deepEqual(await enterOrder('C3', today, [{ product: 'P3', quantity: 1 }]), [{ price: 40, discount: 0 }]);
  assert.ok(!(await findCompeting()).includes(`${prefix}C3`));

  await callCodeunit('GrulaTestSetup_AddForAllCustomers', { itemNo: `${prefix}P3`, price: 0, discountPercent: 10, includesVat: false });
  assert.deepEqual(await enterOrder('C3', today, [{ product: 'P3', quantity: 1 }]), [{ price: 42, discount: 10 }]);
  const competing = await findCompeting();
  assert.ok(competing.includes(`${prefix}C3`));
  assert.ok(!competing.includes(`${prefix}C1`), 'C1 pays 27, which is lower');
  await callCodeunit('GrulaTestSetup_RemoveForAllCustomers', { itemNo: `${prefix}P3` });
});

test('converts to the base unit', async () => {
  const prices = await orderPrices('C3', today, [
    { product: 'P2', quantity: 2, unit: 'GRULA6' },
    { product: 'P2', quantity: 1, unit: 'GRULA6' },
    { product: 'P1', quantity: 1, unit: 'GRULA6' },
  ]);
  assert.deepEqual(prices, [45 * 6, 50 * 6, 100 * 6], '12 pieces reach the break at 10, and 6 do not');
});

test('follows a new rule, and moves the customer it names', async () => {
  const before = await readPriceGroup('C4');
  await grula.addPriceList({ Product: `${prefix}P1`, Client: `${prefix}C4` }, ownCurrency, ['2026-01-01T00:00:00Z', null, 81.5]);
  const result = await connector.run('copy');
  assert.equal(result.exitCode, 0, result.error);
  assert.deepEqual(connector.report.movedCustomers, [`${prefix}C4`]);
  assert.notEqual(await readPriceGroup('C4'), before);
  await compareOrdersWithGrula(['C4', 'C1'], [today, priceDay]);
});

test('overwrites manual price changes', async () => {
  const priceList = await readPriceGroup('C1');
  const { records } = await readService<{ records: { line: number; item: string; from: string; to: string }[] }>('ReadPrices', { priceList, after: 0, limit: 1000 });
  const line = records.find(({ item }) => item === `${prefix}P3`);
  assert.ok(line);
  await callService('ChangePrices', { priceList, remove: [], update: [{ ...line, price: 1 }], add: [] });
  assert.deepEqual(await orderPrices('C1', today, [{ product: 'P3', quantity: 1 }]), [1]);
  const result = await connector.run('copy');
  assert.equal(result.exitCode, 0, result.error);
  await compareOrdersWithGrula(['C1'], [today]);
});

test('stops when many prices disappear, unless told otherwise', async () => {
  connector.configure({ ...config, drivers: { ...config.drivers, Product: { product: 'Vendor Item No.' } } });
  const priceGroup = await readPriceGroup('C1');
  const result = await connector.run('copy');
  assert.equal(result.exitCode, 3);
  assert.match(result.error, /Nothing was changed/);
  assert.equal(await readPriceGroup('C1'), priceGroup);
  assert.deepEqual(await orderPrices('C3', today, [{ product: 'P2', quantity: 10 }]), [45]);
  connector.configure(config);
});

test('leaves a customer alone whose Customer Price Group was changed by hand', async () => {
  await callService('AssignPriceList', { customer: `${prefix}C2`, priceGroup: '' });
  const result = await connector.run('copy');
  assert.equal(result.exitCode, 0, result.error);
  assert.deepEqual(connector.report.takenBackCustomers, [`${prefix}C2`]);
  assert.equal(await readPriceGroup('C2'), '');
});

test('hands customers back', async () => {
  const result = await connector.run('hand-back', '--all', '--yes');
  assert.equal(result.exitCode, 0, result.error);
  assert.equal(await readPriceGroup('C1'), '');
  assert.deepEqual(await orderPrices('C1', today, [{ product: 'P1', quantity: 1 }]), [ownPrice]);
});
