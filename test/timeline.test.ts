import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays, dayOf, firstDayPricedAfter, noonOf, toInstant } from '../src/days.ts';
import type { PriceRow, StoredPriceRow } from '../src/erps/erp.ts';
import { planChange, toPriceOfDay, toRows } from '../src/timeline.ts';

const row = (price: number, from: string | null, to: string | null, minQuantity = 0): PriceRow => ({ minQuantity, from, to, price });
const store = (...rows: PriceRow[]): StoredPriceRow[] => rows.map((stored, index) => ({ ...stored, id: String(index) }));

test('days start at local midnight, also when the clock changes', () => {
  assert.equal(toInstant('2026-03-29', '00:00:00', 'Europe/Warsaw').toISOString(), '2026-03-28T23:00:00.000Z');
  assert.equal(toInstant('2026-03-29', '23:59:59', 'Europe/Warsaw').toISOString(), '2026-03-29T21:59:59.000Z');
  assert.equal(noonOf('2026-10-25', 'America/New_York').toISOString(), '2026-10-25T16:00:00.000Z');
  assert.equal(dayOf(new Date('2026-12-31T23:30:00Z'), 'Europe/Warsaw'), '2027-01-01');
});

test('a change after noon is priced from the next day', () => {
  assert.equal(firstDayPricedAfter(new Date('2027-01-01T00:00:00Z'), 'Europe/Warsaw'), '2027-01-01');
  assert.equal(firstDayPricedAfter(new Date('2027-01-01T15:00:00Z'), 'Europe/Warsaw'), '2027-01-02');
});

test('equal neighbouring prices become one row, and the last one stays open', () => {
  const prices = (price: number): { minQuantity: number; price: number }[] => [{ minQuantity: 0, price }];
  assert.deepEqual(
    toRows([
      { from: '2027-01-01', prices: prices(10) },
      { from: '2027-01-05', prices: prices(10) },
      { from: '2027-01-09', prices: prices(12) },
    ]),
    [row(10, '2027-01-01', '2027-01-08'), row(12, '2027-01-09', null)],
  );
});

test('a gap without a price ends the row', () => {
  assert.deepEqual(
    toRows([
      { from: '2027-01-01', prices: [{ minQuantity: 0, price: 10 }] },
      { from: '2027-01-05', prices: [] },
      { from: '2027-01-09', prices: [{ minQuantity: 0, price: 10 }] },
    ]),
    [row(10, '2027-01-01', '2027-01-04'), row(10, '2027-01-09', null)],
  );
});

test('a Quantity Break with the same price as the one before is left out, but a later higher one stays', () => {
  const [period] = [{ from: '2027-01-01', prices: [{ minQuantity: 0, price: 10 }, { minQuantity: 5, price: 10 }, { minQuantity: 10, price: 9 }, { minQuantity: 20, price: 10 }] }];
  assert.deepEqual(toRows([period]).map(({ minQuantity }) => minQuantity), [0, 10, 20]);
});

test('a new list starts without a start date', () => {
  const change = planChange('p', [], [row(10, '2027-01-01', null)], '2027-01-01', false);
  assert.deepEqual(change?.add, [row(10, null, null)]);
});

test('nothing changes when the price stays the same on a later day', () => {
  assert.equal(planChange('p', store(row(10, null, null)), [row(10, '2027-01-05', null)], '2027-01-05', true), undefined);
});

test('a new price keeps the old one for documents of earlier days', () => {
  const change = planChange('p', store(row(10, null, null)), [row(12, '2027-01-05', null)], '2027-01-05', true);
  assert.deepEqual(change?.rows, [row(10, null, '2027-01-04'), row(12, '2027-01-05', null)]);
  assert.deepEqual(change?.update.map(({ id, to }) => [id, to]), [['0', '2027-01-04']]);
  assert.equal(change?.add.length, 1);
  assert.equal(change?.remove.length, 0);
});

test('prices older than 90 days are removed', () => {
  const today = '2027-06-01';
  const change = planChange('p', store(row(9, null, addDays(today, -91)), row(10, addDays(today, -90), null)), [row(10, today, null)], today, true);
  assert.deepEqual(change?.remove.map(({ id }) => id), ['0']);
});

test('a product without a price loses only the days from today on', () => {
  const change = planChange('p', store(row(10, null, null)), [], '2027-01-05', true);
  assert.deepEqual(change?.rows, [row(10, null, '2027-01-04')]);
});

test('rows of another form are removed even when the prices are right', () => {
  const foreign: StoredPriceRow = { ...row(5, null, null), id: 'x', isForeign: true };
  const change = planChange('p', [...store(row(10, null, null)), foreign], [row(10, '2027-01-05', null)], '2027-01-05', true);
  assert.deepEqual(change?.remove, [foreign]);
  assert.equal(change?.add.length, 0);
});

test('a price list without days holds the price of today', () => {
  const rows = [row(10, '2027-01-01', '2027-01-08'), row(9, '2027-01-01', null, 5), row(12, '2027-01-09', null)];
  assert.deepEqual(toPriceOfDay(rows, '2027-01-09'), [row(12, null, null)]);
  assert.deepEqual(toPriceOfDay([row(12, '2027-01-09', null)], '2027-01-01'), []);
});
