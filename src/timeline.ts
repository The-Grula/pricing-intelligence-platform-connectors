import type { PriceChange, PriceRow, StoredPriceRow } from './erps/erp.ts';
import { addDays, type Day } from './days.ts';

const daysOfHistory = 90;

export interface PricePeriod {
  from: Day;
  prices: { minQuantity: number; price: number }[];
}

function isSamePrice(first: number, second: number): boolean {
  return Math.abs(first - second) < 1e-6;
}

function isSameRow(first: PriceRow, second: PriceRow): boolean {
  return (
    first.minQuantity === second.minQuantity && first.from === second.from && first.to === second.to && isSamePrice(first.price, second.price)
  );
}

function joinRows(rows: PriceRow[]): PriceRow[] {
  const joined: PriceRow[] = [];

  for (const row of [...rows].sort((first, second) => first.minQuantity - second.minQuantity || (first.from ?? '').localeCompare(second.from ?? ''))) {
    const last = joined.at(-1);

    if (last?.minQuantity === row.minQuantity && last.to !== null && row.from === addDays(last.to, 1) && isSamePrice(last.price, row.price)) {
      last.to = row.to;
    } else {
      joined.push({ ...row });
    }
  }

  return joined;
}

function dropRepeatedPrices(prices: PricePeriod['prices']): PricePeriod['prices'] {
  const sorted = [...prices].sort((first, second) => first.minQuantity - second.minQuantity);
  return sorted.filter(({ price }, index) => index === 0 || !isSamePrice(price, (sorted[index - 1] as { price: number }).price));
}

export function toRows(periods: PricePeriod[]): PriceRow[] {
  return joinRows(
    periods.flatMap(({ from, prices }, index) => {
      const next = periods[index + 1];
      return dropRepeatedPrices(prices).map(({ minQuantity, price }) => ({ minQuantity, price, from, to: next ? addDays(next.from, -1) : null }));
    }),
  );
}

export function coversDay(rows: PriceRow[], day: Day): boolean {
  return rows.some(({ from, to }) => (from ?? day) <= day && (to ?? day) >= day);
}

function keepHistory(stored: PriceRow[], today: Day): PriceRow[] {
  const yesterday = addDays(today, -1);
  const history: (PriceRow & { to: Day })[] = [];
  const past = stored
    .map(({ minQuantity, price, from, to }) => ({ minQuantity, price, from, to: to !== null && to < yesterday ? to : yesterday }))
    .filter(({ from, to }) => (from ?? to) <= to && to >= addDays(today, -daysOfHistory))
    .sort((first, second) => first.minQuantity - second.minQuantity || (first.from ?? '').localeCompare(second.from ?? ''));

  for (const row of past) {
    const last = history.at(-1);
    if (last?.minQuantity !== row.minQuantity || (row.from !== null && row.from > last.to)) history.push(row);
  }

  return history;
}

/** What a price list without days and quantities can hold: the price of today. */
export function toPriceOfDay(rows: PriceRow[], day: Day): PriceRow[] {
  const row = rows.find(({ minQuantity, from, to }) => minQuantity === 0 && (from ?? day) <= day && (to ?? day) >= day);
  return row ? [{ minQuantity: 0, from: null, to: null, price: row.price }] : [];
}

export function planChange(productId: string, stored: StoredPriceRow[], wanted: PriceRow[], today: Day, keepsHistory: boolean): PriceChange | undefined {
  const own = stored.filter(({ isForeign }) => !isForeign);
  const rows = joinRows(keepsHistory ? [...keepHistory(own, today), ...wanted] : wanted.map((row) => (row.from === today ? { ...row, from: null } : row)));
  const unmatched = [...own];
  const take = (matches: (candidate: StoredPriceRow) => boolean): StoredPriceRow | undefined => {
    const index = unmatched.findIndex(matches);
    return index === -1 ? undefined : unmatched.splice(index, 1)[0];
  };
  const changed = rows.filter((row) => !take((candidate) => isSameRow(candidate, row)));
  const update: StoredPriceRow[] = [];
  const add: PriceRow[] = [];

  for (const row of changed) {
    const match = take((candidate) => candidate.minQuantity === row.minQuantity && candidate.from === row.from);
    if (match) update.push({ ...row, id: match.id });
    else add.push(row);
  }

  const remove = [...unmatched, ...stored.filter(({ isForeign }) => isForeign)];
  return add.length + update.length + remove.length === 0 ? undefined : { productId, rows, add, update, remove };
}
