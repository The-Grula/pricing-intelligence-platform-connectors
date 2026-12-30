import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { GrulaSetup } from '../grula.ts';
import { ConnectorFolder } from '../run-connector.ts';
import { type Case, readCases, readUncheckedLines } from '../sales-checks.ts';
import { timeZone, today } from '../scenario.ts';
import { callCodeunit, companyName, create, findCompany, url } from './api.ts';

const prefix = `S${Date.now().toString(36)}-`.toUpperCase();
const customer = `${prefix}C1`;
const past = '2025-01-01T00:00:00Z';
const products = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'];
const connectorUser = { name: `${prefix}SALES`, password: `Grula-${randomUUID()}` };
let connector: ConnectorFolder;

interface OrderLine {
  item: string;
  quantity: number;
  price: number;
  discount?: number;
  unit?: string;
}

async function enterOrder(lines: OrderLine[], { isReleased = true, includesVat = false, shippingAgent = '' } = {}): Promise<string> {
  const request = {
    customer,
    isReleased,
    includesVat,
    shippingAgent,
    lines: lines.map(({ item, discount = 0, unit = '', ...line }) => ({ item: prefix + item, discount, unit, ...line })),
  };
  return (await callCodeunit('GrulaTestSetup_ReleaseOrder', { request: JSON.stringify(request) })) as string;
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
  await findCompany();
  await callCodeunit('GrulaTestSetup_CreateConnectorUser', { userName: connectorUser.name, password: connectorUser.password, permissionSets: 'GRULA SALES' });
  await callCodeunit('GrulaTestSetup_AddShippingAgent', { agent: 'EXPRESS' });
  await create('customers', { number: customer, displayName: 'Dealer', country: 'PL' });
  await callCodeunit('GrulaTestSetup_PrepareCustomer', { customerNo: customer });

  for (const product of products) {
    await create('items', { number: prefix + product, displayName: `Part ${product}`, type: product === 'P6' ? 'Service' : 'Inventory', unitPrice: 100 });
    await callCodeunit('GrulaTestSetup_PrepareItem', { itemNo: prefix + product });
  }

  const currency = JSON.parse((await callCodeunit('GrulaPriceCopy_ReadCompany')) as string).currency as string;
  const grula = await GrulaSetup.start();
  await grula.addDriver('Product', products.map((product) => prefix + product), 'Article');
  await grula.addDriver('Client', [customer], 'Client');
  await grula.addDriver('Delivery', ['Express']);
  for (const product of products) await grula.addPriceList({ Product: prefix + product }, currency, [past, null, 100]);
  const delivery = await grula.addCategory('Delivery', 1, { Delivery: 'Way of delivery', Client: 'Client' });
  await grula.addDiscount(delivery, { Delivery: 'Express', Client: customer }, 'decreaseByPercent', [past, null, 10]);

  connector = new ConnectorFolder(
    {
      erp: { type: 'businessCentral', url, company: companyName },
      timeZone,
      drivers: { Product: { product: 'No.' }, Client: { customer: 'No.' }, Delivery: { leaveOut: true } },
      sales: { drivers: { Delivery: { order: 'Shipping Agent Code' } } },
    },
    { BC_USER: connectorUser.name, BC_PASSWORD: connectorUser.password },
  );
});

let orderNo = '';
let invoiceNo = '';

test('finds a wrong price on a released order, and nothing on an open one', async () => {
  orderNo = await enterOrder([
    { item: 'P1', quantity: 10, price: 100 },
    { item: 'P1', quantity: 2, price: 600, unit: 'GRULA6' },
    { item: 'P2', quantity: 10, price: 100, discount: 20 },
    { item: 'P3', quantity: 4, price: 100 },
    { item: 'P6', quantity: 1, price: 25 },
  ]);
  await enterOrder([{ item: 'P4', quantity: 1, price: 1 }], { isReleased: false });
  await enterOrder([{ item: 'P1', quantity: 3, price: 125 }], { includesVat: true });
  await send();

  const cases = await readCases();
  const wrong = find(cases, 'P2');
  assert.deepEqual([wrong.step, wrong.status, wrong.belowAmount, wrong.aboveAmount], ['ErpOrder', 'Undecided', 200, 0]);
  assert.equal(cases.filter(({ product }) => product.startsWith(prefix)).length, 1, JSON.stringify(cases));
  const unchecked = (await readUncheckedLines()).filter(({ product }) => product.startsWith(prefix));
  assert.deepEqual(unchecked.map(({ product, reason }) => [product, reason]), [[`${prefix}P6`, 'NotAProduct']]);
});

test('the user of the connector can only read', async () => {
  const { exitCode, error } = await connector.run('preview');
  assert.notEqual(exitCode, 0);
  assert.match(error, /permission/i);
  await assert.rejects(callCodeunit('GrulaPriceCopy_CreatePriceList', { request: '{"code":"GTEST","name":"Grula","currency":""}' }, connectorUser), /permission/i);
});

test('reads driver values from the order, and forgets a deleted one', async () => {
  const express = await enterOrder([{ item: 'P4', quantity: 10, price: 100 }], { shippingAgent: 'EXPRESS' });
  await send();
  assert.deepEqual([find(await readCases(), 'P4').aboveAmount, find(await readCases(), 'P4').step], [100, 'ErpOrder']);

  await callCodeunit('GrulaTestSetup_DeleteOrder', { orderNo: express });
  await send();
  assert.ok(!(await readCases()).some(({ product }) => product === `${prefix}P4`));
});

test('sending again changes nothing', async () => {
  assert.match(await send(), /, 0 lines were new or changed/);
  assert.match(await send('--from', today), /, 0 lines were new or changed/);
});

test('shows where the price first went wrong, and counts the sale once', async () => {
  invoiceNo = (await callCodeunit('GrulaTestSetup_PostOrder', { orderNo, itemNo: `${prefix}P3`, price: 90, quantityToShip: 0 })) as string;
  await send();
  const cases = await readCases();
  assert.deepEqual([find(cases, 'P2').step, find(cases, 'P2').belowAmount], ['ErpOrder', 200]);
  assert.deepEqual([find(cases, 'P3').step, find(cases, 'P3').belowAmount], ['Invoice', 40]);
});

test('counts a partly invoiced order once', async () => {
  const partial = await enterOrder([{ item: 'P5', quantity: 10, price: 90 }]);
  await callCodeunit('GrulaTestSetup_PostOrder', { orderNo: partial, itemNo: `${prefix}P5`, price: 90, quantityToShip: 4 });
  await send();
  assert.equal(find(await readCases(), 'P5').belowAmount, 100);
});

test('cancelling the invoice settles its cases', async () => {
  await callCodeunit('GrulaTestSetup_CancelInvoice', { invoiceNo });
  await send();
  const cases = await readCases();
  assert.deepEqual([find(cases, 'P2').status, find(cases, 'P3').status], ['Corrected', 'Corrected']);
  assert.ok(!(await readUncheckedLines()).some(({ product, reason }) => product.startsWith(prefix) && reason === 'CreditWithoutInvoice'));
});
