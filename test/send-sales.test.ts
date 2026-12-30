import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { run } from '../src/cli.ts';
import { subtractMonths } from '../src/days.ts';
import { findCreditedLines } from '../src/erps/credited-line.ts';
import { mergeSpecifications, readField, toSpecification } from '../src/erps/odoo/fields.ts';
import { FakeBusinessCentral, type SalesRecord } from './fakes/fake-business-central.ts';
import { environmentId, FakeGrula, type SentLine } from './fakes/fake-grula.ts';

const start = new Date('2027-01-15T08:00:00Z');
const day = '2027-01-15';

let grula: FakeGrula;
let bc: FakeBusinessCentral;
let folder: string;
let now: Date;
let pauses: number[];
let onSleep: () => void;

async function runConnector(...args: string[]): Promise<{ exitCode: number; output: string; error: string }> {
  let output = '';
  let error = '';
  const exitCode = await run([...args, '--folder', folder], {
    env: { GRULA_TOKEN: 'pip_test', BC_USER: 'connector', BC_PASSWORD: 'key' },
    now: () => now,
    sleep: (milliseconds) => {
      pauses.push(milliseconds);
      onSleep();
      return Promise.resolve();
    },
    writeOutput: (text) => (output += text),
    writeError: (text) => (error += text),
  });
  return { exitCode, output, error };
}

async function send(...args: string[]): Promise<string> {
  const { exitCode, output, error } = await runConnector('send-sales', ...args);
  assert.equal(exitCode, 0, error);
  return output;
}

function configure(changes: Record<string, unknown> = {}): void {
  const config = {
    grula: { url: grula.server.url, environmentId },
    erp: { type: 'businessCentral', url: `${bc.server.url}/BC`, company: 'CRONUS' },
    timeZone: 'Europe/Warsaw',
    drivers: { Product: { product: 'No.' }, Client: { customer: 'No.' }, Country: { value: 'PL' }, Delivery: { leaveOut: true } },
    ...changes,
  };
  writeFileSync(join(folder, 'connector.json'), JSON.stringify(config));
}

function order(number: string, changes: Partial<SalesRecord> = {}): SalesRecord {
  return { number, day, changedAt: now.toISOString(), customer: 'C1', lines: [{ line: 10000, no: 'P1', quantity: 10, amount: 1000 }], ...changes };
}

function getLine(key: string): SentLine {
  const line = grula.salesLines.get(key);
  assert.ok(line, `${key} is missing in ${[...grula.salesLines.keys()].join(', ')}`);
  return line;
}

beforeEach(async () => {
  now = start;
  pauses = [];
  onSleep = () => undefined;
  folder = mkdtempSync(join(tmpdir(), 'grula-erp-'));
  grula = new FakeGrula();
  bc = new FakeBusinessCentral();
  await Promise.all([grula.server.start(), bc.server.start()]);
  Object.assign(grula.drivers, { Product: ['P1'], Client: ['C1'], Country: ['PL'], Delivery: ['Express'] });
  bc.customers.set('C1', { name: 'One', currency: 'EUR', priceGroup: '', discountGroup: '', fields: { 'No.': 'C1' } });
  for (const item of ['P1', 'P2']) bc.items.set(item, { name: item, fields: { 'No.': item } });
  configure();
});

afterEach(() => {
  grula.server.stop();
  bc.server.stop();
  rmSync(folder, { recursive: true });
});

test('sends the net price of the base unit under the names Grula’s rules use', async () => {
  grula.names.Product = 'Article';
  bc.orders.push(order('O1', { lines: [{ line: 10000, no: 'P1', quantity: 12, amount: 1100 }, { line: 20000, no: 'DISCOUNT', quantity: 1, amount: -50, isItem: false }] }));
  assert.match(await send(), /Sent 2 lines of 1 orders, and 0 lines of 0 invoices and credit notes, 2 lines were new or changed/);

  const line = getLine('ErpOrder O1 10000');
  assert.deepEqual([line.quantity, line.netPrice, line.documentDate, line.isProduct], [12, 91.666667, day, true]);
  assert.deepEqual(line.drivers, [{ name: 'Article', value: 'P1' }, { name: 'Client', value: 'C1' }, { name: 'Country', value: 'PL' }], 'without the driver that is left out');
  const discount = getLine('ErpOrder O1 20000');
  assert.deepEqual([discount.quantity, discount.netPrice, discount.isProduct], [-1, 50, false]);
});

test('links invoices to their orders, and reads order fields', async () => {
  configure({ sales: { drivers: { Delivery: { order: 'Shipping Agent Code' } } } });
  const lines = [
    { line: 10000, no: 'P1', quantity: 10, amount: 900, orderNo: 'O1', orderLine: 10000 },
    { line: 20000, no: 'P1', quantity: 1, amount: 90, orderNo: 'O2', orderLine: 10000 },
  ];
  bc.invoices.push(order('I1', { orderNo: 'O1', orderDay: '2027-01-02', orderFields: { 'Shipping Agent Code': 'EXPRESS' }, lines }));
  await send();

  const own = getLine('Invoice I1 10000');
  assert.deepEqual([own.origin, own.orderDate], [{ step: 'ErpOrder', document: 'O1', line: '10000' }, '2027-01-02']);
  assert.deepEqual(own.drivers.at(-1), { name: 'Delivery', value: 'EXPRESS' });
  const other = getLine('Invoice I1 20000');
  assert.deepEqual([other.origin?.document, other.orderDate], ['O2', undefined]);
  assert.ok(!other.drivers.some(({ name }) => name === 'Delivery'), 'the header belongs to another order, so the value is not known');
});

test('links credit memos to the invoice line, and sends them as negative', async () => {
  bc.invoices.push(order('I1'));
  bc.creditMemos.push(order('M1', { creditedInvoice: 'I1', lines: [{ line: 5000, no: 'P1', quantity: 2, amount: 200 }] }));
  await send();
  const credit = getLine('Invoice M1 5000');
  assert.deepEqual([credit.quantity, credit.netPrice, credit.creditedInvoice], [-2, 100, { document: 'I1', line: '10000' }]);
});

test('starts today, and later reads only what changed', async () => {
  bc.orders.push(order('OLD', { day: '2027-01-14' }), order('O1', { changedAt: '2027-01-15T06:30:00Z' }));
  await send();
  assert.deepEqual([...grula.salesLines.keys()], ['ErpOrder O1 10000']);

  now = new Date('2027-01-17T08:00:00Z');
  bc.orders.push(order('O2', { day: '2027-01-17' }));
  assert.match(await send(), /Sent 1 lines of 1 orders/);
  assert.equal(grula.salesLines.size, 2);
});

test('sends older documents when asked to, and all of them again when a driver mapping changes', async () => {
  bc.orders.push(order('OLD', { day: '2026-02-01', changedAt: '2026-02-01T08:00:00Z' }), order('O1', { changedAt: '2027-01-15T06:30:00Z' }));
  await send();
  assert.match(await send('--from', '2026-01-15'), /Sent 2 lines of 2 orders/);

  now = new Date('2027-01-17T08:00:00Z');
  assert.match(await send(), /Sent 0 lines/);
  configure({ drivers: { Product: { product: 'No.' } } });
  assert.match(await send(), /Sent 2 lines of 2 orders, .* 2 lines were new or changed/);
});

test('refuses a day it can’t start with', async () => {
  for (const [from, message] of [['2025-12-14', /from 2025-12-15 to 2027-01-15/], ['2027-01-16', /from 2025-12-15/], ['2027-02-30', /a day such as/], ['yesterday', /a day such as/]] as const) {
    const { exitCode, error } = await runConnector('send-sales', '--from', from);
    assert.equal(exitCode, 2);
    assert.match(error, message);
  }

  assert.equal(subtractMonths('2027-03-31', 13), '2026-02-28');
});

test('withdraws removed lines and cancelled orders, but not invoiced ones', async () => {
  const lines = [{ line: 10000, no: 'P1', quantity: 1, amount: 100 }, { line: 20000, no: 'P2', quantity: 1, amount: 100 }];
  bc.orders.push(order('O1', { lines }), order('O2'), order('O3'));
  await send();
  bc.orders = [order('O1', { lines: lines.slice(0, 1) })];
  bc.invoices.push(order('I3', { lines: [{ line: 10000, no: 'P1', quantity: 10, amount: 1000, orderNo: 'O3', orderLine: 10000 }] }));
  await send();
  assert.deepEqual([...grula.salesLines.keys()].sort(), ['ErpOrder O1 10000', 'ErpOrder O3 10000', 'Invoice I3 10000']);
});

test('sends many lines in several requests without splitting a document, unless it is too long', async () => {
  const lines = (count: number): SalesRecord['lines'] => Array.from({ length: count }, (_, index) => ({ line: index + 1, no: 'P1', quantity: 1, amount: 100 }));
  bc.orders.push(order('O1', { lines: lines(600) }), order('O2', { lines: lines(600) }), order('O3', { lines: lines(2100) }), order('O4'));
  await send();
  const requests = grula.server.requests.filter(({ path }) => path.endsWith('/sales-lines')).map(({ body }) => body as { step: string; lines: unknown[]; completeDocuments: string[] });
  assert.deepEqual(
    requests.map(({ step, lines: sent, completeDocuments }) => [step, sent.length, completeDocuments]),
    [
      ['ErpOrder', 600, ['O1']],
      ['ErpOrder', 600, ['O2']],
      ['ErpOrder', 1000, []],
      ['ErpOrder', 1000, []],
      ['ErpOrder', 100, []],
      ['ErpOrder', 1, ['O4']],
      ['Invoice', 0, []],
    ],
    'also without invoices, Grula hears that the ERP is connected',
  );
  assert.equal(grula.salesLines.size, 3301);
});

test('needs neither price lists nor customers in the ERP', async () => {
  bc.usesPriceLists = false;
  await send();
  assert.equal(bc.server.count('POST', /GrulaPriceCopy_/), 0);
});

test('explains that sales checks are switched off, and sends everything later', async () => {
  bc.orders.push(order('O1'));
  grula.hasSalesChecks = false;
  const { exitCode, error } = await runConnector('send-sales');
  assert.equal(exitCode, 2);
  assert.match(error, /Sales checks are not switched on/);
  grula.hasSalesChecks = true;
  assert.match(await send(), /1 lines were new or changed/);
});

test('keeps running, and goes back to an earlier day only once', async () => {
  bc.orders.push(order('OLD', { day: '2026-12-01', changedAt: '2026-12-01T08:00:00Z' }));
  let rounds = 0;
  onSleep = () => {
    rounds += 1;
    now = new Date(now.getTime() + 7_200_000);
    if (rounds === 3) throw new Error('enough');
  };
  await assert.rejects(runConnector('send-sales', '--every', '15', '--from', '2026-12-01'), /enough/);
  assert.deepEqual(pauses, [900_000, 900_000, 900_000]);
  const orders = grula.server.requests.filter(({ path, body }) => path.endsWith('/sales-lines') && (body as { step: string }).step === 'ErpOrder');
  assert.deepEqual(orders.map(({ body }) => (body as { lines: unknown[] }).lines.length), [1, 0, 0]);
});

test('finds the credited line only when it is clear', () => {
  const line = (id: string, product: string, quantity: number, price: number, orderLine?: string) => ({ id, product, quantity, amount: quantity * price, ...(orderLine && { orderLine }) });
  const invoice = [line('1', 'A', 1, 10, 'x'), line('2', 'B', 1, 10), line('3', 'B', 1, 20), line('4', 'C', 5, 10), line('5', 'C', 5, 10), line('6', 'C', 1, 10)];
  const find = (...credits: ReturnType<typeof line>[]): (string | undefined)[] => {
    const found = findCreditedLines(credits, invoice);
    return credits.map(({ id }) => found.get(id));
  };
  assert.deepEqual(find(line('a', 'Z', 1, 1, 'x'), line('b', 'A', 1, 2)), ['1', '1'], 'by order line, and by product');
  assert.deepEqual(find(line('a', 'B', 1, 20), line('b', 'B', 1, 5)), ['3', undefined]);
  assert.deepEqual(find(line('a', 'C', 5, 10), line('b', 'C', 5, 10), line('c', 'C', 5, 10)), ['4', '5', undefined], 'each line once');
});

test('asks Odoo for each field once, and reads attributes', () => {
  assert.deepEqual(mergeSpecifications(toSpecification(['ref', 'country_id.code'], ['partner_id']), toSpecification(['partner_id.ref', 'partner_id.country_id'])), {
    partner_id: { fields: { ref: {}, country_id: { fields: { code: {} } } } },
  });
  const [name, attribute] = ['name', 'attribute_id'];
  const values = { product_template_attribute_value_ids: { fields: { [name]: {}, [attribute]: { fields: { name: {} } } } } };
  assert.deepEqual(toSpecification(['attribute:Color'], ['product_id']), { product_id: { fields: values } });
  assert.deepEqual(readField({ product_template_attribute_value_ids: [{ name: 'Red', attribute_id: { name: 'Color' } }] }, 'attribute:Color'), ['Red']);
});
