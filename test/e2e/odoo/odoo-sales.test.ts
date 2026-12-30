import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { GrulaSetup } from '../grula.ts';
import { ConnectorFolder } from '../run-connector.ts';
import { type Case, readCases, readUncheckedLines } from '../sales-checks.ts';
import { timeZone, today } from '../scenario.ts';
import { create, findId, odoo, readCompanyCurrency, url } from './api.ts';

const salesKey = process.env.ODOO_SALES_API_KEY ?? '';
const prefix = `S${Date.now().toString(36)}-`.toUpperCase();
const past = '2025-01-01T00:00:00Z';
const productIds = new Map<string, number>();
let customerId = 0;
let connector: ConnectorFolder;

type OrderLine = Record<string, unknown> & { product?: string };

async function createOrder(lines: OrderLine[], vals: Record<string, unknown> = {}): Promise<number> {
  const id = await create('sale.order', {
    partner_id: customerId,
    order_line: lines.map(({ product, ...line }) => [0, 0, { ...line, ...(product && { product_id: productIds.get(product) }) }]),
    ...vals,
  });
  return id;
}

async function confirm(id: number): Promise<void> {
  await odoo('sale.order', 'action_confirm', { ids: [id] });
}

/** Creates the invoice of an order the way the button does, and posts it after a change by hand. */
async function invoice(orderId: number, prices: Record<string, number> = {}): Promise<number> {
  const context = { active_model: 'sale.order', active_ids: [orderId], active_id: orderId };
  const [wizard] = await odoo<number[]>('sale.advance.payment.inv', 'create', { vals_list: [{ advance_payment_method: 'delivered' }], context });
  await odoo('sale.advance.payment.inv', 'create_invoices', { ids: [wizard], context });
  const id = await findId('account.move', [['line_ids.sale_line_ids.order_id', '=', orderId], ['state', '=', 'draft']]);

  for (const [product, price] of Object.entries(prices)) {
    const line = await findId('account.move.line', [['move_id', '=', id], ['product_id', '=', productIds.get(product)], ['display_type', '=', 'product']]);
    await odoo('account.move', 'write', { ids: [id], vals: { invoice_line_ids: [[1, line, { price_unit: price }]] } });
  }

  await odoo('account.move', 'action_post', { ids: [id] });
  return id;
}

async function send(...args: string[]): Promise<string> {
  const { exitCode, output, error } = await connector.run('send-sales', ...args);
  assert.equal(exitCode, 0, error);
  return output;
}

function find(cases: Case[], product: string): Case {
  const matches = cases.filter((candidate) => candidate.product === prefix + product);
  assert.equal(matches.length, 1, `${product}: ${JSON.stringify(cases)}`);
  return matches[0] as Case;
}

before(async () => {
  assert.ok(salesKey, 'ODOO_SALES_API_KEY is needed. See test/e2e/README.md');
  const currency = await readCompanyCurrency();
  customerId = await create('res.partner', { name: 'Dealer', ref: `${prefix}C1`, is_company: true });

  for (const product of ['P1', 'P2', 'P3', 'P4']) {
    productIds.set(product, await create('product.product', { name: `Part ${product}`, default_code: prefix + product, list_price: 100, invoice_policy: 'order' }));
  }

  productIds.set('Freight', await create('product.product', { name: 'Freight', default_code: `${prefix}F`, type: 'service', list_price: 25, invoice_policy: 'order' }));

  const grula = await GrulaSetup.start();
  await grula.addDriver('Product', ['P1', 'P2', 'P3', 'P4'].map((product) => prefix + product), 'Article');
  await grula.addDriver('Client', [`${prefix}C1`], 'Client');
  await grula.addDriver('Delivery', ['Express']);
  for (const product of ['P1', 'P2', 'P3', 'P4']) await grula.addPriceList({ Product: prefix + product }, currency, [past, null, 100]);
  const freight = await grula.addCategory('Delivery', 1, { Delivery: 'Way of delivery', Client: 'Client' });
  await grula.addDiscount(freight, { Delivery: 'Express', Client: `${prefix}C1` }, 'decreaseByPercent', [past, null, 10]);

  connector = new ConnectorFolder(
    {
      erp: { type: 'odoo', url, database: 'grula' },
      timeZone,
      drivers: { Product: { product: 'default_code' }, Client: { customer: 'ref' }, Delivery: { leaveOut: true } },
      sales: { drivers: { Delivery: { order: 'client_order_ref' } } },
    },
    { ODOO_API_KEY: salesKey },
  );
});

let orderId = 0;
let invoiceId = 0;

test('finds a wrong price on a confirmed order, and nothing on a quotation', async () => {
  const pack = await findId('uom.uom', [['name', '=', 'Pack of 6']]);
  orderId = await createOrder([
    { product: 'P1', product_uom_qty: 10, price_unit: 100 },
    { product: 'P1', product_uom_qty: 2, price_unit: 600, product_uom_id: pack },
    { product: 'P2', product_uom_qty: 10, price_unit: 100, discount: 20 },
    { product: 'P3', product_uom_qty: 4, price_unit: 100 },
    { product: 'Freight', product_uom_qty: 1, price_unit: 25 },
    { display_type: 'line_note', name: 'Call before delivery' },
  ]);
  await createOrder([{ product: 'P4', product_uom_qty: 1, price_unit: 1 }]);
  await confirm(orderId);
  assert.match(await send(), /Sent \d+ lines of \d+ orders/);

  const cases = await readCases();
  const wrong = find(cases, 'P2');
  assert.deepEqual([wrong.step, wrong.status, wrong.belowAmount, wrong.aboveAmount], ['ErpOrder', 'Undecided', 200, 0]);
  assert.equal(cases.filter(({ product }) => product.startsWith(prefix)).length, 1, JSON.stringify(cases));
  const unchecked = (await readUncheckedLines()).filter(({ product }) => product.startsWith(prefix));
  assert.deepEqual(unchecked.map(({ product, reason }) => [product, reason]), [[`${prefix}F`, 'NotAProduct']]);
});

test('reads driver values from the order', async () => {
  const express = await createOrder([{ product: 'P4', product_uom_qty: 10, price_unit: 100 }], { client_order_ref: 'Express' });
  await confirm(express);
  await send();
  assert.deepEqual([find(await readCases(), 'P4').aboveAmount, find(await readCases(), 'P4').step], [100, 'ErpOrder']);
});

test('sending again changes nothing', async () => {
  assert.match(await send(), /, 0 lines were new or changed/);
  assert.match(await send('--from', today), /, 0 lines were new or changed/);
});

test('shows where the price first went wrong, and counts the sale once', async () => {
  invoiceId = await invoice(orderId, { P3: 90 });
  await send();
  const cases = await readCases();
  assert.deepEqual([find(cases, 'P2').step, find(cases, 'P2').belowAmount], ['ErpOrder', 200]);
  assert.deepEqual([find(cases, 'P3').step, find(cases, 'P3').belowAmount], ['Invoice', 40]);
});

test('a credit note for the whole invoice settles its cases', async () => {
  const context = { active_model: 'account.move', active_ids: [invoiceId] };
  const journal = await findId('account.journal', [['type', '=', 'sale']]);
  const [wizard] = await odoo<number[]>('account.move.reversal', 'create', { vals_list: [{ journal_id: journal, reason: 'Wrong prices', date: today }], context });
  await odoo('account.move.reversal', 'refund_moves', { ids: [wizard], context });
  const credit = await findId('account.move', [['reversed_entry_id', '=', invoiceId]]);
  await odoo('account.move', 'action_post', { ids: [credit] });
  await send();
  const cases = await readCases();
  assert.deepEqual([find(cases, 'P2').status, find(cases, 'P3').status], ['Corrected', 'Corrected']);
  assert.ok(!(await readUncheckedLines()).some(({ product, reason }) => product.startsWith(prefix) && reason === 'CreditWithoutInvoice'));
});

test('a cancelled order leaves its case', async () => {
  const [express] = await odoo<{ id: number }[]>('sale.order', 'search_read', { domain: [['partner_id', '=', customerId], ['client_order_ref', '=', 'Express']], fields: ['id'] });
  await odoo('sale.order', '_action_cancel', { ids: [express?.id] }).catch(() => odoo('sale.order', 'action_cancel', { ids: [express?.id] }));
  await send();
  assert.ok(!(await readCases()).some(({ product }) => product === `${prefix}P4`));
});
