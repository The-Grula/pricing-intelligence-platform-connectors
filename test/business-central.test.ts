import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { run } from '../src/cli.ts';
import type { CopyReport } from '../src/connector.ts';
import { addDays } from '../src/days.ts';
import { FakeBusinessCentral } from './fakes/fake-business-central.ts';
import { environmentId, FakeGrula } from './fakes/fake-grula.ts';

const today = '2026-12-29';
const inDays = (count: number): string => addDays(today, count);
const past = '2026-01-01T00:00:00Z';
const countries: Record<string, string> = { C1: 'PL', C2: 'DE', C3: 'PL', C4: 'PL' };
const customers = Object.keys(countries);

let grula: FakeGrula;
let bc: FakeBusinessCentral;
let folder: string;
let now: Date;

async function runConnector(...args: string[]): Promise<{ exitCode: number; output: string; error: string }> {
  let output = '';
  let error = '';
  const exitCode = await run([...args, '--folder', folder], {
    env: { GRULA_TOKEN: 'pip_test', BC_USER: 'connector', BC_PASSWORD: 'key' },
    now: () => now,
    sleep: () => Promise.resolve(),
    writeOutput: (text) => (output += text),
    writeError: (text) => (error += text),
  });
  return { exitCode, output, error };
}

async function succeed(...args: string[]): Promise<string> {
  const { exitCode, output, error } = await runConnector(...args);
  assert.equal(exitCode, 0, error);
  return output;
}

function configure(erp: Record<string, unknown> = {}): void {
  const config = {
    grula: { url: grula.server.url, environmentId },
    erp: { type: 'businessCentral', url: `${bc.server.url}/BC`, company: 'CRONUS', ...erp },
    timeZone: 'Europe/Warsaw',
    customers: { filter: { 'Customer Posting Group': 'DEALER' } },
    drivers: { Product: { product: 'No.' }, Client: { customer: 'No.' }, Country: { customer: 'Country/Region Code' } },
  };
  writeFileSync(join(folder, 'connector.json'), JSON.stringify(config));
}

function assertOrdersMatch(codes: string[], day: string, date = day): void {
  for (const code of codes) {
    for (const item of ['P1', 'P2', 'P3']) {
      for (const quantity of [1, 9, 10, 100]) {
        const currency = bc.customers.get(code)?.currency as string;
        const expected = grula.price({ Product: item, Client: code, Country: countries[code] as string }, currency, `${date}T11:00:00Z`, quantity);
        assert.equal(bc.orderPrice(code, item, day, quantity), expected ?? 777, `${code} ${item} × ${quantity} on ${day}`);
      }
    }
  }
}

beforeEach(async () => {
  now = new Date(`${today}T08:00:00Z`);
  folder = mkdtempSync(join(tmpdir(), 'grula-erp-'));
  grula = new FakeGrula();
  bc = new FakeBusinessCentral();
  await Promise.all([grula.server.start(), bc.server.start()]);
  Object.assign(grula.drivers, { Product: ['P1', 'P2', 'P3', 'P4'], Client: customers, Country: ['PL', 'DE'] });
  const price = { currency: 'EUR', from: past, to: null };
  grula.prices.push(
    { ...price, values: { Product: 'P1' }, amount: 100, to: `${inDays(5)}T00:00:00Z` },
    { ...price, values: { Product: 'P1' }, amount: 120, from: `${inDays(5)}T00:00:00Z` },
    { ...price, values: { Product: 'P2' }, amount: 50 },
    { ...price, values: { Product: 'P3' }, amount: 30 },
    { ...price, values: { Product: 'P1' }, amount: 90, currency: 'USD' },
  );
  grula.discounts.push({ values: { Country: 'DE' }, percent: 10, from: past, to: null });
  grula.deals.push({ values: { Client: 'C3', Product: 'P2' }, currency: 'EUR', from: inDays(-3), to: inDays(7), breaks: { 10: 45, 100: 39.99 } });
  for (const code of customers) {
    bc.customers.set(code, {
      name: `Dealer ${code}`,
      currency: code === 'C4' ? 'USD' : 'EUR',
      priceGroup: code === 'C1' ? 'RETAIL' : '',
      discountGroup: code === 'C2' ? 'LARGE' : '',
      fields: { 'No.': code, 'Country/Region Code': countries[code] as string, 'Customer Posting Group': 'DEALER' },
    });
  }
  bc.customers.set('X', { name: 'Not a dealer', currency: 'EUR', priceGroup: '', discountGroup: '', fields: { 'No.': 'X', 'Country/Region Code': '', 'Customer Posting Group': 'OTHER' } });
  for (const item of ['P1', 'P2', 'P3', 'P4']) bc.items.set(item, { name: `Item ${item}`, fields: { 'No.': item } });
  configure();
});

afterEach(() => {
  grula.server.stop();
  bc.server.stop();
  rmSync(folder, { recursive: true });
});

test('check leaves no price behind', async () => {
  assert.match(await succeed('check'), /4 customers and 4 products/);
  assert.deepEqual(bc.lines, []);
  assert.ok([...bc.priceLists.values()].every(({ isActive }) => !isActive));
});

test('orders cost what Grula says, 90 days ahead and after a later copy', async () => {
  await succeed('switch-over', '--all', '--yes');
  for (const day of [today, inDays(4), inDays(5), inDays(7), inDays(8), inDays(80)]) assertOrdersMatch(customers, day);
  now = new Date(`${inDays(6)}T08:00:00Z`);
  await succeed('copy');
  for (const day of [today, inDays(4), inDays(6), inDays(8)]) assertOrdersMatch(customers, day);
});

test('a copy without news writes nothing', async () => {
  await succeed('copy');
  const writes = bc.server.count('POST', /ChangePrices/);
  assert.ok(writes > 0);
  await succeed('copy');
  assert.equal(bc.server.count('POST', /ChangePrices/), writes);
});

test('hand-back restores the price group, also when there was none', async () => {
  await succeed('switch-over', '--all', '--yes');
  assert.match(bc.customers.get('C1')?.priceGroup ?? '', /^G[0-9A-F]{8}$/);
  await succeed('hand-back', '--all', '--yes');
  assert.deepEqual(customers.map((code) => bc.customers.get(code)?.priceGroup), ['RETAIL', '', '', '']);
});

test('only a lower price of another list keeps a customer from being switched over', async () => {
  bc.addOtherPrice({ item: 'P1', price: 120 });
  bc.addOtherPrice({ item: 'P1', price: 100, to: inDays(4) });
  bc.addOtherPrice({ item: 'P1', price: 1, currency: 'USD', to: inDays(-1) });
  bc.addOtherPrice({ item: 'P4', price: 1 });
  assert.match(await succeed('switch-over', '--customer', 'C1'), /Would be switched over \(1\)/);
});

test('a price that undercuts Grula only later is found too', async () => {
  bc.addOtherPrice({ item: 'P1', price: 110, from: inDays(10) });
  bc.addOtherPrice({ item: 'P2', price: 46, source: 'Customer', sourceNo: 'C3', minQuantity: 10, to: inDays(7) });
  bc.addOtherPrice({ item: 'P3', price: 99, source: 'Customer', sourceNo: 'C2', hasVariant: true });
  const output = await succeed('switch-over', '--all');
  assert.match(output, /C1: P1 has a Competing Price: price list S00001 has the price 110 since 2027-01-08/);
  assert.match(output, /C2: P3 has a Competing Price: .* for a variant/);
  assert.match(output, /C4 Dealer C4/, 'prices in euros do not touch a customer in dollars');
  await succeed('preview');
  const { competing } = JSON.parse(readFileSync(join(folder, 'report.json'), 'utf8')) as CopyReport;
  assert.equal(competing.length, 3);
  assert.ok(!competing.some(({ customer, product }) => customer === 'C3' && product === 'P2'), '45 from 10 pieces on is lower than 46');
});

test('a price that undercuts Grula only with a discount is found', async () => {
  bc.addOtherPrice({ item: 'P3', price: 32 });
  bc.addDiscount(10, { item: 'P3', source: 'Customer', sourceNo: 'C3', minQuantity: 10 });
  bc.addOtherPrice({ item: 'P1', price: 95, allowsDiscount: false });
  bc.addOtherPrice({ item: 'P2', price: 46, itemDiscountGroup: 'PARTS' });
  bc.addDiscount(5, { item: '', itemDiscountGroup: 'PARTS', source: 'Customer Disc. Group', sourceNo: 'LARGE' });
  await succeed('preview');
  const { competing } = JSON.parse(readFileSync(join(folder, 'report.json'), 'utf8')) as CopyReport;
  assert.deepEqual(competing.map(({ customer, product, description }) => [customer, product, description]).sort(), [
    ['C1', 'P1', 'price list S00001 has the price 95'],
    ['C1', 'P2', 'price list S00001 has the price 46'],
    ['C2', 'P1', 'price list S00001 has the price 95'],
    ['C2', 'P2', 'price list S00001 has the price 46 less the discount of 5% in price list S00002'],
    ['C3', 'P1', 'price list S00001 has the price 95'],
    ['C3', 'P2', 'price list S00001 has the price 46'],
    ['C3', 'P3', 'price list S00001 has the price 32 less the discount of 10% in price list S00002 from 10 pieces on'],
  ]);
});

test('a discount on all items counts for items with and without a discount group', async () => {
  bc.addOtherPrice({ item: 'P2', price: 52, itemDiscountGroup: 'PARTS' });
  bc.addOtherPrice({ item: 'P3', price: 31 });
  bc.addDiscount(10, { item: '' });
  await succeed('preview');
  const { competing } = JSON.parse(readFileSync(join(folder, 'report.json'), 'utf8')) as CopyReport;
  assert.deepEqual(competing.filter(({ customer }) => customer === 'C1').map(({ product }) => product), ['P2', 'P3']);
});

test('a price that rises with the quantity is reported, because Business Central would take the lower one', async () => {
  grula.deals[0] = { values: { Client: 'C3', Product: 'P2' }, currency: 'EUR', from: inDays(-3), to: inDays(7), breaks: { 10: 60 } };
  await succeed('copy');
  const { notCopied } = JSON.parse(readFileSync(join(folder, 'report.json'), 'utf8')) as CopyReport;
  assert.equal(notCopied.length, 1);
  assert.match(notCopied[0]?.reason ?? '', /rises to 60 from 10 pieces/);
});

test('preview reports prices with more decimals than Business Central keeps', async () => {
  bc.unitPriceDecimals = 1;
  await succeed('preview');
  const { notCopied } = JSON.parse(readFileSync(join(folder, 'report.json'), 'utf8')) as CopyReport;
  assert.match(notCopied[0]?.reason ?? '', /keeps 1 decimals, but the price is 39.99/);
});

test('switch-over shows a customer who was taken off by hand and would be switched over again', async () => {
  await succeed('switch-over', '--customer', 'C2', '--yes');
  Object.assign(bc.customers.get('C2') ?? {}, { priceGroup: '' });
  assert.match(await succeed('switch-over', '--customer', 'C2'), /Would be switched over \(1\)/);
  assert.match(await succeed('switch-over', '--customer', 'C2', '--yes'), /Switched over \(1\)/);
});

test('lines someone added to a copied list are removed, and are no disappearing prices', async () => {
  await succeed('switch-over', '--customer', 'C1', '--yes');
  const priceList = bc.customers.get('C1')?.priceGroup as string;
  bc.addOtherPrice({ priceList, line: 90, source: 'Customer Price Group', sourceNo: priceList, item: 'P4', price: 1, hasVariant: true });
  await succeed('copy');
  assert.ok(bc.lines.every(({ isOwn }) => isOwn));
});

test('explains what is missing in Business Central', async () => {
  bc.usesPriceLists = false;
  for (const command of ['preview', 'copy']) assert.match((await runConnector(command)).error, /New sales pricing experience/);
  bc.usesPriceLists = true;
  configure({ company: 'Other' });
  assert.match((await runConnector('check')).error, /Is the extension "Grula Price Copy" installed/);
});

test('reads and writes more prices than fit in one request', async () => {
  const items = Array.from({ length: 1100 }, (_, index) => `X${String(index).padStart(4, '0')}`);
  grula.drivers.Product?.push(...items);
  for (const item of items) {
    bc.items.set(item, { name: item, fields: { 'No.': item } });
    grula.prices.push({ values: { Product: item }, amount: 5, currency: 'EUR', from: past, to: null });
  }
  await succeed('copy');
  assert.equal(bc.lines.filter(({ item }) => item === 'X1099').length, 3);
  assert.match(await succeed('copy'), /0 products changed/);
});
