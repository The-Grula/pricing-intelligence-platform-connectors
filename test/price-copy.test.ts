import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { DriverMapping } from '../src/config.ts';
import type { ErpCustomer, ErpProduct } from '../src/erps/erp.ts';
import { GrulaClient } from '../src/grula/client.ts';
import { type PriceCopy, planPriceCopy } from '../src/price-copy.ts';
import type { Runtime } from '../src/runtime.ts';
import { environmentId, FakeGrula } from './fakes/fake-grula.ts';

const today = '2026-12-29';
const past = '2026-01-01T00:00:00Z';
const drivers: Record<string, DriverMapping> = { Product: { product: 'sku' }, Client: { customer: 'ref' } };
const runtime: Runtime = { env: {}, now: () => new Date(`${today}T08:00:00Z`), sleep: () => Promise.resolve(), writeOutput: () => undefined, writeError: () => undefined };
const customer = (ref: string, currency = 'EUR'): ErpCustomer => ({ id: ref, code: ref, name: ref, fields: { ref }, currency, priceList: null });
const product = (sku: string): ErpProduct => ({ id: sku, code: sku, name: sku, fields: { sku } });

let grula: FakeGrula;

function plan(customers: ErpCustomer[], products: ErpProduct[], mapping = drivers): Promise<PriceCopy> {
  const client = new GrulaClient(runtime, grula.server.url, 'pip_test', environmentId);
  return planPriceCopy({ client, drivers: mapping, customers, products, today, timeZone: 'Europe/Warsaw', sleep: runtime.sleep });
}

const pricesOf = (copy: PriceCopy, group = 0): Record<string, number[]> =>
  Object.fromEntries([...(copy.groups[group]?.rowsByProduct ?? [])].map(([id, rows]) => [id, rows.map(({ price }) => price)]));

beforeEach(async () => {
  grula = new FakeGrula();
  await grula.server.start();
  grula.drivers.Product = ['A', 'B', 'C'];
  grula.drivers.Client = ['1', '2', '3'];
  grula.prices.push(
    ...['A', 'B', 'C'].map((sku, index) => ({ values: { Product: sku }, amount: 10 + index, currency: 'EUR', from: past, to: null })),
    { values: { Product: 'A', Client: '3' }, amount: 7, currency: 'EUR', from: past, to: null },
  );
});

afterEach(() => grula.server.stop());

test('customers no rule tells apart share one list', async () => {
  const copy = await plan([customer('1'), customer('2'), customer('3'), customer('1x', 'USD')], [product('A')]);
  assert.deepEqual(copy.groups.map(({ customers }) => customers.map(({ code }) => code)).sort(), [['1', '2'], ['1x'], ['3']]);
});

test('lookups are marked as a price copy, so that Grula keeps them out of analytics', async () => {
  await plan([customer('1')], [product('A')]);
  const lookups = grula.server.requests.filter(({ path }) => path === '/api/v1/prices');
  assert.ok(lookups.length > 0 && lookups.every(({ headers }) => headers['x-price-copy'] === 'true'));
});

test('values match without regard to case and surrounding spaces', async () => {
  assert.deepEqual(pricesOf(await plan([customer('1')], [product(' a ')])), { ' a ': [10] });
});

test('one price that cannot be calculated costs only that price', async () => {
  grula.brokenValues.add('B');
  const copy = await plan([customer('1')], ['A', 'B', 'C'].map(product));
  assert.deepEqual(pricesOf(copy), { A: [10], C: [12] });
  assert.match(copy.missing[0]?.reason ?? '', /can't calculate the price/);
});

test('a refusal that goes away is no missing price', async () => {
  grula.brokenValues.add('B');
  const client = new GrulaClient(runtime, grula.server.url, 'pip_test', environmentId);
  const sleep = (): Promise<void> => Promise.resolve(void grula.brokenValues.clear());
  const copy = await planPriceCopy({ client, drivers, customers: [customer('1')], products: ['A', 'B'].map(product), today, timeZone: 'Europe/Warsaw', sleep });
  assert.deepEqual(pricesOf(copy), { A: [10], B: [11] });
});

test('stops when every price is refused', async () => {
  for (const sku of ['A', 'B', 'C']) grula.brokenValues.add(sku);
  await assert.rejects(plan([customer('1')], ['A', 'B', 'C'].map(product)), /Grula answered 500/);
});

test('a cached price of an older Pricing Version is looked up again', async () => {
  grula.pricingVersion = 5;
  grula.staleAnswers.set('A', 1);
  assert.deepEqual(pricesOf(await plan([customer('1')], ['A', 'B'].map(product))), { A: [10], B: [11] });
});

test('an outdated price that cannot be calculated any more costs only that price', async () => {
  grula.pricingVersion = 5;
  grula.staleAnswers.set('A', 1).set('B', 1);
  grula.brokenValues.add('B');
  const copy = await plan([customer('1')], ['A', 'B', 'C'].map(product));
  assert.deepEqual(pricesOf(copy), { A: [10], C: [12] });
  assert.match(copy.missing[0]?.reason ?? '', /can't calculate the price/);
});

test('starts again when prices change while they are read', async () => {
  let changes = 0;
  grula.onLookup = () => {
    if (changes++ > 0) return;
    grula.pricingVersion += 1;
    for (const price of grula.prices) price.amount += 1;
  };
  const copy = await plan([customer('1')], [product('A')]);
  assert.equal(copy.pricingVersion, 2);
  assert.deepEqual(pricesOf(copy), { A: [11] });
});

test('gives up when prices keep changing', async () => {
  grula.onLookup = () => (grula.pricingVersion += 1);
  await assert.rejects(plan([customer('1')], [product('A')]), /kept changing/);
});

test('refuses to guess about a driver that rules use but nobody mapped', async () => {
  await assert.rejects(plan([customer('1')], [product('A')], { Product: { product: 'sku' } }), /depend on "Client"/);
  const copy = await plan([customer('3')], [product('A')], { Product: { product: 'sku' }, Client: { leaveOut: true } });
  assert.deepEqual(pricesOf(copy), { A: [10] });
});

test('a fixed value applies to every price', async () => {
  const copy = await plan([customer('1')], [product('A')], { Product: { product: 'sku' }, Client: { value: '3' } });
  assert.deepEqual(pricesOf(copy), { A: [7] });
  await assert.rejects(plan([customer('1')], [product('A')], { Product: { product: 'sku' }, Client: { value: 'nobody' } }), /no such value/);
});

test('a value that is written in two ways is unmatched once', async () => {
  const { unmatched } = await plan([customer('1')], ['New', 'NEW'].map(product));
  assert.deepEqual(unmatched.map(({ value, codes }) => [value, codes]), [['New', ['New', 'NEW']]]);
});

test('stops when two Price Groups would share the name of a price list', async () => {
  const codes = ['54403', '150207'];
  grula.drivers.Client = codes;
  grula.prices.push(...codes.map((code, index) => ({ values: { Product: 'A', Client: code }, amount: index + 1, currency: 'EUR', from: past, to: null })));
  await assert.rejects(plan(codes.map((code) => customer(code)), [product('A')]), /two Price Groups/);
});

test('a driver can have another name in rules', async () => {
  grula.names.Product = 'Article';
  assert.deepEqual(pricesOf(await plan([customer('1')], [product('A')])), { A: [10] });
});

test('a price of 0 is a missing price', async () => {
  (grula.prices[0] as { amount: number }).amount = 0;
  const copy = await plan([customer('1')], [product('A')]);
  assert.deepEqual(pricesOf(copy), {});
  assert.equal(copy.missing[0]?.reason, 'the price in Grula is 0');
});

test('looks up many prices in requests of at most 100', async () => {
  const skus = Array.from({ length: 250 }, (_, index) => `S${index}`);
  grula.drivers.Product = skus;
  grula.prices.splice(0, 4, ...skus.map((sku, index) => ({ values: { Product: sku }, amount: index + 1, currency: 'EUR', from: past, to: null })));
  const copy = await plan([customer('1')], skus.map(product), { Product: { product: 'sku' } });
  assert.equal(copy.groups[0]?.rowsByProduct.size, 250);
  assert.equal(grula.server.count('POST', '/api/v1/prices'), 3);
});
