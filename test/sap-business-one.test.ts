import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { run } from '../src/cli.ts';
import type { CopyReport } from '../src/connector.ts';
import { addDays } from '../src/days.ts';
import type { State } from '../src/state.ts';
import { environmentId, FakeGrula } from './fakes/fake-grula.ts';
import { FakeServiceLayer } from './fakes/fake-service-layer.ts';

const today = '2026-12-29';
const inDays = (count: number): string => addDays(today, count);
const past = '2026-01-01T00:00:00Z';
const customers = ['C1', "C'2", 'C3', 'C4'];
const countries: Record<string, string> = { C1: 'PL', "C'2": 'DE', C3: 'PL', C4: 'PL' };

let grula: FakeGrula;
let sap: FakeServiceLayer;
let folder: string;
let now: Date;

async function runConnector(...args: string[]): Promise<{ exitCode: number; output: string; error: string }> {
  let output = '';
  let error = '';
  const exitCode = await run([...args, '--folder', folder], {
    env: { GRULA_TOKEN: 'pip_test', SAP_PASSWORD: 'secret' },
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

const readReport = (): CopyReport => JSON.parse(readFileSync(join(folder, 'report.json'), 'utf8')) as CopyReport;
const readState = (): State => JSON.parse(readFileSync(join(folder, 'state.json'), 'utf8')) as State;

function configure(settings: Record<string, unknown> = {}): void {
  const config = {
    grula: { url: grula.server.url, environmentId },
    erp: { type: 'sapBusinessOne', url: sap.server.url, companyDatabase: 'SBODEMO', user: 'connector' },
    timeZone: 'Europe/Warsaw',
    drivers: { Product: { product: 'ItemCode' }, Client: { customer: 'CardCode' }, Country: { customer: 'Country' } },
    ...settings,
  };
  writeFileSync(join(folder, 'connector.json'), JSON.stringify(config));
}

function setDay(day: string): void {
  now = new Date(`${day}T08:00:00Z`);
}

function assertOrdersMatch(codes: string[], day: string, items = ['P1', 'P2', 'P3']): void {
  for (const code of codes) {
    for (const item of items) {
      for (const quantity of [1, 9, 10, 100]) {
        const currency = sap.find('BusinessPartners', code).Currency === 'EUR' ? 'EUR' : 'USD';
        const expected = grula.price({ Product: item, Client: code, Country: countries[code] as string }, currency, `${day}T11:00:00Z`, quantity);
        assert.equal(sap.orderPrice(code, item, day, quantity), expected ?? 0, `${code} ${item} × ${quantity} on ${day}`);
      }
    }
  }
}

beforeEach(async () => {
  setDay(today);
  folder = mkdtempSync(join(tmpdir(), 'grula-erp-'));
  grula = new FakeGrula();
  sap = new FakeServiceLayer();
  await Promise.all([grula.server.start(), sap.server.start()]);
  grula.drivers.Product = ['P1', 'P2', 'P3', 'P4'];
  grula.drivers.Client = customers;
  grula.drivers.Country = ['PL', 'DE'];
  const price = { currency: 'USD', from: past, to: null };
  grula.prices.push(
    { ...price, values: { Product: 'P1' }, amount: 100, to: `${inDays(5)}T00:00:00Z` },
    { ...price, values: { Product: 'P1' }, amount: 120, from: `${inDays(5)}T00:00:00Z` },
    { ...price, values: { Product: 'P2' }, amount: 50 },
    { ...price, values: { Product: 'P3' }, amount: 30 },
    { ...price, values: { Product: 'P1' }, amount: 90, currency: 'EUR' },
  );
  grula.discounts.push({ values: { Country: 'DE' }, percent: 10, from: past, to: null });
  grula.deals.push({ values: { Client: 'C3', Product: 'P2' }, currency: 'USD', from: inDays(-3), to: inDays(7), breaks: { 10: 45, 100: 39.99 } });
  for (const code of customers) sap.addCustomer(code, { Country: countries[code], ...(code === 'C4' && { Currency: 'EUR' }) });
  for (const item of ['P1', 'P2', 'P3', 'P4']) sap.addItem(item, 777);
  configure();
});

afterEach(() => {
  grula.server.stop();
  sap.server.stop();
  rmSync(folder, { recursive: true });
});

test('check writes, reads back and removes a price, and closes the session', async () => {
  assert.match(await succeed('check'), /4 customers and 4 products/);
  assert.equal(sap.table('PriceLists').length, 1);
  assert.equal(sap.sessions.size, 0);
  assert.equal(grula.server.count('POST', '/api/v1/prices'), 0);
});

test('preview changes nothing', async () => {
  const before = JSON.stringify(sap.tables);
  assert.match(await succeed('preview'), /P4 in Grula USD \w{8} from 2026-12-29: Grula has no price/);
  assert.equal(JSON.stringify(sap.tables), before);
});

test('copy fills new price lists and leaves customers alone', async () => {
  await succeed('copy');
  assert.equal(sap.table('PriceLists').length, 5);
  assert.ok(customers.every((code) => sap.orderPrice(code, 'P1', today, 1) === 777));
  assert.deepEqual(sap.table('SpecialPrices'), []);
  const writes = sap.server.count('PATCH', /Items/);
  await succeed('copy');
  assert.equal(sap.server.count('PATCH', /Items/), writes, 'nothing is written twice');
});

test('orders of switched customers cost what Grula says, day after day', async () => {
  await succeed('switch-over', '--all', '--yes');
  assertOrdersMatch(customers, today);

  for (const day of [inDays(4), inDays(5), inDays(7), inDays(8)]) {
    setDay(day);
    await succeed('copy');
    assertOrdersMatch(customers, day);
  }

  assert.deepEqual(sap.table('SpecialPrices'), [], 'the special price ended with the Customer Deal');
});

test('the days of a Customer Deal are in SAP before they start', async () => {
  await succeed('switch-over', '--customer', 'C3', '--yes');
  assert.equal(sap.orderPrice('C3', 'P2', inDays(7), 10), 45);
  assert.equal(sap.orderPrice('C3', 'P2', inDays(8), 10), 50);
});

test('a changed Customer Deal replaces the special price', async () => {
  await succeed('switch-over', '--customer', 'C3', '--yes');
  grula.deals[0] = { values: { Client: 'C3', Product: 'P2' }, currency: 'USD', from: inDays(-3), to: inDays(20), breaks: { 10: 41 } };
  await succeed('copy');
  assertOrdersMatch(['C3'], today);
  assert.equal(sap.table('SpecialPrices').length, 1);
});

test('hand-back restores the price list and removes special prices', async () => {
  await succeed('switch-over', '--all', '--yes');
  await succeed('hand-back', '--all');
  assert.notEqual(sap.find('BusinessPartners', 'C3').PriceListNum, 1);
  await succeed('hand-back', '--all', '--yes');
  assert.ok(sap.table('BusinessPartners').every(({ PriceListNum }) => PriceListNum === 1));
  assert.deepEqual(sap.table('SpecialPrices'), []);
  assert.deepEqual(readState().customers, {});
});

test('a customer with other price sources is not switched over', async () => {
  sap.table('SpecialPrices').push({ CardCode: 'C1', ItemCode: 'P1', Price: 5, SpecialPriceDataAreas: [] });
  Object.assign(sap.find('BusinessPartners', "C'2"), { DiscountPercent: 3 });
  Object.assign(sap.find('BusinessPartners', 'C3'), { GroupCode: 105 });
  sap.table('EnhancedDiscountGroups').push({ AbsEntry: 7, Type: 'dgt_CustomerGroup', ObjectCode: '105', Active: 'tYES', ValidTo: null });
  sap.table('BlanketAgreements').push({ AgreementNo: 9, BPCode: 'C4', Status: 'asApproved', EndDate: `${inDays(9)}T00:00:00Z` });
  const output = await succeed('switch-over', '--all', '--yes');
  assert.match(output, /Switched over \(0\)/);
  assert.match(output, /C1: P1 has a Competing Price: a special price/);
  assert.match(output, /C'2: .*discount of 3%/);
  assert.match(output, /C3: .*discount group 7/);
  assert.match(output, /C4: .*blanket agreement 9/);
  assert.ok(sap.table('BusinessPartners').every(({ PriceListNum }) => PriceListNum === 1));
});

test('a special price someone adds later is reported, not overwritten', async () => {
  await succeed('switch-over', '--customer', 'C1', '--yes');
  sap.table('SpecialPrices').push({ CardCode: 'C1', ItemCode: 'P2', Price: 5, SpecialPriceDataAreas: [] });
  grula.deals.push({ values: { Client: 'C1', Product: 'P2' }, currency: 'USD', from: inDays(-3), to: inDays(7), breaks: { 5: 44 } });
  await succeed('copy');
  assert.equal(sap.orderPrice('C1', 'P2', today, 1), 5);
  assert.deepEqual(readReport().competing.map(({ customer, product }) => [customer, product]), [['C1', 'P2']]);
});

test('a customer taken off by hand loses the special prices too', async () => {
  await succeed('switch-over', '--customer', 'C3', '--yes');
  Object.assign(sap.find('BusinessPartners', 'C3'), { PriceListNum: 1 });
  await succeed('copy');
  assert.deepEqual(readReport().takenBackCustomers, ['C3']);
  assert.deepEqual(sap.table('SpecialPrices'), []);
  assert.equal(sap.find('BusinessPartners', 'C3').PriceListNum, 1);
});

test('unknown customers are refused until their value is created', async () => {
  grula.drivers.Client = customers.filter((code) => code !== 'C1');
  grula.prices.push({ values: { Product: 'P1', Client: 'C3' }, amount: 1, currency: 'USD', from: past, to: null });
  assert.match(await succeed('switch-over', '--customer', 'C1', '--yes'), /C1: Grula has no Client "C1"/);
  assert.match(await succeed('create-values'), /Would be added to Grula \(1\)/);
  assert.ok(!grula.drivers.Client.includes('C1'));
  await succeed('create-values', '--yes');
  assert.match(await succeed('switch-over', '--customer', 'C1', '--yes'), /Switched over \(1\)/);
});

test('a copy that would remove many prices stops before the first change', async () => {
  await succeed('switch-over', '--all', '--yes');
  const before = JSON.stringify(sap.tables);
  grula.prices.splice(2, 1);
  grula.deals.length = 0;
  const { exitCode, error } = await runConnector('copy');
  assert.equal(exitCode, 3);
  assert.match(error, /Nothing was changed/);
  assert.equal(JSON.stringify(sap.tables), before);
  await succeed('copy', '--accept-missing');
  assert.equal(sap.orderPrice('C1', 'P2', today, 1), 0);
});

test('a filter that suddenly leaves products out stops the copy', async () => {
  await succeed('switch-over', '--all', '--yes');
  configure({ products: { filter: "ItemCode eq 'P1'" } });
  const { exitCode, error } = await runConnector('copy');
  assert.equal(exitCode, 3);
  assert.match(error, /no longer chosen/);
});

test('logs in again when the session has ended', async () => {
  let isFirst = true;
  grula.onLookup = () => {
    if (isFirst) sap.sessions.clear();
    isFirst = false;
  };
  await succeed('copy');
  assert.equal(sap.logins, 2);
});

test('requests that lose their session together log in only once', async () => {
  for (let index = 0; index < 10; index++) {
    sap.addItem(`X${index}`, 1);
    grula.drivers.Product?.push(`X${index}`);
    grula.prices.push({ values: { Product: `X${index}` }, amount: 5, currency: 'USD', from: past, to: null });
  }
  let isFirst = true;
  sap.onItemUpdate = () => {
    if (isFirst) sap.sessions.clear();
    isFirst = false;
  };
  await succeed('copy');
  assert.equal(sap.logins, 2);
  assert.equal(sap.sessions.size, 0);
});

test('a wrong password is explained', async () => {
  let error = '';
  const exitCode = await run(['check', '--folder', folder], {
    env: { GRULA_TOKEN: 'pip_test', SAP_PASSWORD: 'wrong' },
    now: () => now,
    sleep: () => Promise.resolve(),
    writeOutput: () => undefined,
    writeError: (text) => (error += text),
  });
  assert.equal(exitCode, 2);
  assert.match(error, /did not accept the user, SAP_PASSWORD/);
  assert.ok(!error.includes('wrong'));
});

test('reads more records than fit on a page', async () => {
  for (let index = 0; index < 230; index++) sap.addItem(`X${index}`, 1);
  assert.match(await succeed('check'), /and 234 products/);
});

test('--every copies only when something changed, and goes on after errors', async () => {
  const end = new Error('end of test');
  const passes: (() => void)[] = [
    () => undefined,
    () => (grula.pricingVersion += 1),
    () => (grula.discounts.length = 0),
    () => setDay(inDays(1)),
    () => {
      grula.pricingVersion += 1;
      grula.brokenValues.add('P1').add('P2').add('P3').add('P4');
    },
    () => grula.brokenValues.clear(),
  ];
  let output = '';
  let error = '';
  const watching = run(['copy', '--every', '15', '--folder', folder], {
    env: { GRULA_TOKEN: 'pip_test', SAP_PASSWORD: 'secret' },
    now: () => now,
    sleep: (milliseconds) => {
      if (milliseconds !== 900_000) return Promise.resolve();
      const next = passes.shift();
      if (!next) return Promise.reject(end);
      next();
      return Promise.resolve();
    },
    writeOutput: (text) => (output += text),
    writeError: (text) => (error += text),
  });
  await assert.rejects(watching, end);
  assert.deepEqual(output.trim().split('\n').map((line) => /Pricing Version (\d+)/.exec(line)?.[1]), [undefined, '1', '2', '2', '3']);
  assert.match(error, /Nothing was changed/);
});
