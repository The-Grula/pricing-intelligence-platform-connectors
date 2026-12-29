import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { toInstant } from '../../../src/days.ts';
import type { GrulaSetup } from '../grula.ts';
import { ConnectorFolder } from '../run-connector.ts';
import { askGrula, countries, type Customer, customers, dealEnd, discountDay, inDays, priceDay, type Product, products, setUpRules, timeZone, today } from '../scenario.ts';

const url = process.env.ODOO_URL ?? 'http://127.0.0.1:8169';
const apiKey = process.env.ODOO_API_KEY ?? '';
const prefix = `E${Date.now().toString(36)}-`.toUpperCase();
const ownPrice = 777;
const customerIds = new Map<Customer, number>();
const productIds = new Map<Product, number>();
let ownCurrency = '';
let grula: GrulaSetup;
let connector: ConnectorFolder;
let packId = 0;

const currencyOf = (customer: Customer): string => (customer === 'C5' ? 'EUR' : ownCurrency);

async function odoo<T>(model: string, method: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${url}/json/2/${model}/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'X-Odoo-Database': 'grula' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.ok(response.ok, `${model}.${method}: ${text.slice(0, 500)}`);
  return JSON.parse(text) as T;
}

async function create(model: string, vals: Record<string, unknown>): Promise<number> {
  const [id] = await odoo<number[]>(model, 'create', { vals_list: [vals] });
  return id as number;
}

async function readPriceList(customer: Customer): Promise<string | undefined> {
  const domain = [['id', '=', customerIds.get(customer)]];
  const specification = { specific_property_product_pricelist: { fields: { name: {} } } };
  const { records } = await odoo<{ records: { specific_property_product_pricelist: { name: string } | false }[] }>('res.partner', 'web_search_read', { domain, specification });
  return records[0]?.specific_property_product_pricelist ? records[0].specific_property_product_pricelist.name : undefined;
}

async function orderPrices(customer: Customer, day: string, time: string, lines: { product: Product; quantity: number; uom?: number }[]): Promise<number[]> {
  const id = await create('sale.order', {
    partner_id: customerIds.get(customer),
    date_order: toInstant(day, time, timeZone).toISOString().slice(0, 19).replace('T', ' '),
    order_line: lines.map(({ product, quantity, uom }) => [0, 0, { product_id: productIds.get(product), product_uom_qty: quantity, ...(uom && { product_uom_id: uom }) }]),
  });
  const orderLines = await odoo<{ price_unit: number; discount: number }[]>('sale.order.line', 'search_read', {
    domain: [['order_id', '=', id]],
    fields: ['price_unit', 'discount'],
    order: 'id',
  });
  assert.ok(orderLines.every(({ discount }) => discount === 0));
  return orderLines.map(({ price_unit }) => price_unit);
}

async function compareOrdersWithGrula(chosen: readonly Customer[], days: string[]): Promise<number> {
  const quantities = [1, 9, 10, 99, 100];
  const lines = products.flatMap((product) => quantities.map((quantity) => ({ product, quantity })));
  let compared = 0;

  for (const customer of chosen) {
    for (const day of days) {
      const expected = await Promise.all(lines.map(({ product, quantity }) => askGrula(prefix, customer, product, currencyOf(customer), day, quantity)));

      for (const time of ['00:10:00', '23:50:00']) {
        const actual = await orderPrices(customer, day, time, lines);
        lines.forEach(({ product, quantity }, index) => {
          if (expected[index] === null) return;
          assert.equal(actual[index], expected[index], `${customer} ${product} × ${quantity} on ${day} at ${time}`);
          compared += 1;
        });
      }
    }
  }

  return compared;
}

before(async () => {
  assert.ok(apiKey, 'ODOO_API_KEY is needed. See test/e2e/README.md');
  const { uid } = await odoo<{ uid: number }>('res.users', 'context_get', {});
  const [user] = await odoo<{ company_id: [number, string] }[]>('res.users', 'read', { ids: [uid], fields: ['company_id'] });
  const [company] = await odoo<{ currency_id: [number, string] }[]>('res.company', 'read', { ids: [user?.company_id[0]], fields: ['currency_id'] });
  ownCurrency = company?.currency_id[1] ?? '';
  const old = await odoo<number[]>('product.pricelist', 'search', { domain: [['name', '=like', 'Grula %'], ['active', 'in', [true, false]]] });
  await odoo('product.pricelist', 'unlink', { ids: old });
  const [euro] = await odoo<{ id: number }[]>('res.currency', 'search_read', { domain: [['name', '=', 'EUR'], ['active', 'in', [true, false]]], fields: ['id'] });
  await odoo('res.currency', 'write', { ids: [euro?.id], vals: { active: true } });
  const euroList = await create('product.pricelist', { name: `${prefix}Euro`, currency_id: euro?.id });
  const [pack] = await odoo<{ id: number }[]>('uom.uom', 'search_read', { domain: [['name', '=', 'Pack of 6']], fields: ['id'] });
  packId = pack?.id ?? 0;
  const category = await create('res.partner.category', { name: `${prefix}dealers` });

  for (const customer of customers) {
    const [country] = await odoo<{ id: number }[]>('res.country', 'search_read', { domain: [['code', '=', countries[customer]]], fields: ['id'] });
    const id = await create('res.partner', { name: `Dealer ${customer}`, ref: prefix + customer, is_company: true, country_id: country?.id, category_id: [[4, category]] });
    customerIds.set(customer, id);
  }

  await odoo('res.partner', 'write', { ids: [customerIds.get('C5')], vals: { specific_property_product_pricelist: euroList } });

  for (const product of products) {
    productIds.set(product, await create('product.product', { name: `Part ${product}`, default_code: prefix + product, list_price: ownPrice, taxes_id: [] }));
  }

  grula = await setUpRules(currencyOf, prefix);
  connector = new ConnectorFolder(
    {
      erp: { type: 'odoo', url, database: 'grula' },
      timeZone,
      customers: { filter: [['category_id.name', '=', `${prefix}dealers`]] },
      products: { filter: [['default_code', '=like', `${prefix}%`]] },
      drivers: { Product: { product: 'default_code' }, Client: { customer: 'ref' }, Country: { customer: 'country_id.code' } },
    },
    { ODOO_API_KEY: apiKey },
  );
});

test('checks both systems and leaves nothing behind', async () => {
  const result = await connector.run('check');
  assert.equal(result.exitCode, 0, result.error);
  assert.match(result.output, /5 customers and 6 products/);
  const left = await odoo<unknown[]>('product.pricelist', 'search_read', { domain: [['name', '=like', 'Grula % 00000000']], fields: ['name'] });
  assert.deepEqual(left, []);
});

test('previews without changing anything', async () => {
  const countLists = (): Promise<number> => odoo('product.pricelist', 'search_count', { domain: [] });
  const before = await countLists();
  const result = await connector.run('preview');
  assert.equal(result.exitCode, 0, result.error);
  const { priceLists, missing, unmatched } = connector.report;
  assert.equal(priceLists.length, 5, 'C1, C2, C3, C4 with C-values no rule uses, and C5 in euros');
  assert.ok(missing.some(({ product, reason }) => product === `${prefix}P4` && reason === 'Grula has no price'));
  assert.ok(missing.some(({ product, reason }) => product === `${prefix}P5` && reason.startsWith("Grula can't calculate")));
  assert.ok(missing.some(({ product, from }) => product === `${prefix}P6` && from === discountDay));
  assert.deepEqual(unmatched.map(({ value }) => value), [`${prefix}P4`]);
  assert.equal(await countLists(), before);
});

test('copies prices without touching customers', async () => {
  const result = await connector.run('copy');
  assert.equal(result.exitCode, 0, result.error);
  assert.equal(await readPriceList('C1'), undefined);
  assert.deepEqual(await orderPrices('C1', today, '12:00:00', [{ product: 'P1', quantity: 1 }]), [ownPrice]);
  const again = await connector.run('copy');
  assert.equal(again.exitCode, 0, again.error);
  assert.ok(connector.report.priceLists.every(({ changedProducts, isNew }) => changedProducts === 0 && !isNew), JSON.stringify(connector.report.priceLists));
});

test('switches customers over, and orders then cost what Grula says', async () => {
  const preview = await connector.run('switch-over', '--customer', `${prefix}C1`);
  assert.match(preview.output, /Nothing was changed/);
  assert.equal(await readPriceList('C1'), undefined);

  const result = await connector.run('switch-over', '--all', '--yes');
  assert.equal(result.exitCode, 0, result.error);
  assert.match(result.output, /Switched over \(5\)/);
  const days = [today, inDays(16), discountDay, dealEnd, inDays(21), inDays(29), priceDay, inDays(80)];
  const compared = await compareOrdersWithGrula(customers, days);
  assert.ok(compared > 1000, `only ${compared} prices were compared`);
});

test('converts to the base unit', async () => {
  assert.ok(packId);
  const [deal, tooFew, normal] = await orderPrices('C3', today, '12:00:00', [
    { product: 'P2', quantity: 2, uom: packId },
    { product: 'P2', quantity: 1, uom: packId },
    { product: 'P1', quantity: 1, uom: packId },
  ]);
  assert.equal(deal, 45 * 6, '12 pieces reach the break at 10');
  assert.equal(tooFew, 50 * 6);
  assert.equal(normal, 100 * 6);
});

test('uses the price of the parent company for its contacts', async () => {
  const contact = await create('res.partner', { name: 'Buyer', parent_id: customerIds.get('C1'), type: 'contact' });
  const [partner] = await odoo<{ property_product_pricelist: [number, string] }[]>('res.partner', 'read', { ids: [contact], fields: ['property_product_pricelist'] });
  assert.ok(partner?.property_product_pricelist[1].startsWith((await readPriceList('C1')) ?? 'none'));
});

test('follows a new rule, and moves the customer it names', async () => {
  const before = await readPriceList('C4');
  await grula.addPriceList({ Product: `${prefix}P1`, Client: `${prefix}C4` }, ownCurrency, ['2026-01-01T00:00:00Z', null, 81.5]);
  const result = await connector.run('copy');
  assert.equal(result.exitCode, 0, result.error);
  assert.deepEqual(connector.report.movedCustomers, [`${prefix}C4`]);
  assert.notEqual(await readPriceList('C4'), before);
  assert.ok(before);
  const [old] = await odoo<{ active: boolean }[]>('product.pricelist', 'search_read', {
    domain: [['name', '=', before], ['active', 'in', [true, false]]],
    fields: ['active'],
  });
  assert.equal(old?.active, false, 'the old list is archived');
  await compareOrdersWithGrula(['C4', 'C1'], [today, priceDay]);
});

test('overwrites manual price changes, and keeps yesterday’s prices for backdated orders', async () => {
  const name = await readPriceList('C1');
  const [item] = await odoo<{ id: number }[]>('product.pricelist.item', 'search_read', {
    domain: [['pricelist_id.name', '=', name], ['product_id', '=', productIds.get('P3')]],
    fields: ['id'],
  });
  assert.ok(item);
  await odoo('product.pricelist.item', 'write', { ids: [item.id], vals: { fixed_price: 1 } });
  const [list] = await odoo<{ id: number }[]>('product.pricelist', 'search_read', { domain: [['name', '=', name]], fields: ['id'] });
  assert.ok(list);
  await create('product.pricelist.item', { pricelist_id: list.id, applied_on: '3_global', compute_price: 'percentage', percent_price: 50 });

  const result = await connector.run('copy');
  assert.equal(result.exitCode, 0, result.error);
  await compareOrdersWithGrula(['C1'], [today]);
  assert.deepEqual(await orderPrices('C1', inDays(-1), '12:00:00', [{ product: 'P3', quantity: 1 }]), [1], 'yesterday it did cost 1');
  assert.deepEqual(await orderPrices('C1', today, '12:00:00', [{ product: 'P4', quantity: 1 }]), [ownPrice], 'the added rule is gone');
});

test('stops when many prices disappear, unless told otherwise', async () => {
  connector.configure({
    erp: { type: 'odoo', url, database: 'grula' },
    timeZone,
    customers: { filter: [['category_id.name', '=', `${prefix}dealers`]] },
    products: { filter: [['default_code', '=like', `${prefix}%`]] },
    drivers: { Product: { product: 'default_code' }, Client: { leaveOut: true }, Country: { customer: 'country_id.code' } },
  });
  await odoo('product.product', 'write', { ids: [productIds.get('P3')], vals: { default_code: `${prefix}P3X` } });
  const before = await readPriceList('C1');
  const result = await connector.run('copy');
  assert.equal(result.exitCode, 3);
  assert.match(result.error, /Nothing was changed/);
  assert.equal(await readPriceList('C1'), before);

  const accepted = await connector.run('copy', '--accept-missing');
  assert.equal(accepted.exitCode, 0, accepted.error);
  assert.deepEqual(await orderPrices('C1', today, '12:00:00', [{ product: 'P1', quantity: 1 }, { product: 'P3', quantity: 1 }]), [100, ownPrice]);
  assert.equal(await readPriceList('C1'), await readPriceList('C3'), 'without the Client driver they are one Price Group');
});

test('leaves a customer alone whose price list was changed by hand', async () => {
  await odoo('res.partner', 'write', { ids: [customerIds.get('C2')], vals: { specific_property_product_pricelist: false } });
  const result = await connector.run('copy');
  assert.equal(result.exitCode, 0, result.error);
  assert.deepEqual(connector.report.takenBackCustomers, [`${prefix}C2`]);
  assert.equal(await readPriceList('C2'), undefined);
});

test('hands customers back', async () => {
  const result = await connector.run('hand-back', '--all', '--yes');
  assert.equal(result.exitCode, 0, result.error);
  assert.equal(await readPriceList('C1'), undefined);
  assert.equal(await readPriceList('C5'), `${prefix}Euro`);
  assert.deepEqual(await orderPrices('C1', today, '12:00:00', [{ product: 'P1', quantity: 1 }]), [ownPrice]);
});
