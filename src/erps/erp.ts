import type { Day } from '../days.ts';

export interface PriceRow {
  minQuantity: number;
  from: Day | null;
  to: Day | null;
  price: number;
}

export interface StoredPriceRow extends PriceRow {
  id: string;
  /** Not written by the connector in this form, so it is always removed. */
  isForeign?: true;
}

export interface ErpRecord {
  id: string;
  code: string;
  name: string;
  fields: Record<string, string>;
  problem?: string;
}

export interface ErpCustomer extends ErpRecord {
  currency: string;
  priceList: string | null;
}

export type ErpProduct = ErpRecord;

export interface CopiedPriceList {
  id: string;
  name: string;
}

export interface PriceChange {
  productId: string;
  rows: PriceRow[];
  add: PriceRow[];
  update: StoredPriceRow[];
  remove: StoredPriceRow[];
}

export interface CompetingPrice {
  customerId: string;
  product: string;
  description: string;
}

/** For an ERP whose price lists hold neither days nor quantities. Prices with Quantity Breaks are then kept per customer. */
export interface CustomerPrices {
  read(customerId: string): Promise<Map<string, StoredPriceRow[]>>;
  change(customer: ErpCustomer, changes: PriceChange[]): Promise<void>;
}

/** The rows each customer gets, by product. */
export type CopiedPrices = ReadonlyMap<string, ReadonlyMap<string, PriceRow[]>>;

export interface Erp {
  readonly name: string;
  readonly identity: string;
  readonly customerPrices?: CustomerPrices;
  findProblems(): Promise<string[]>;
  findWarnings(): Promise<string[]>;
  readCustomers(fields: string[], ids?: string[]): Promise<ErpCustomer[]>;
  readProducts(fields: string[]): Promise<ErpProduct[]>;
  findUnsupported(rows: PriceRow[]): string | undefined;
  readCopiedPriceLists(): Promise<CopiedPriceList[]>;
  createPriceList(name: string, currency: string): Promise<string>;
  readPrices(priceListId: string): Promise<Map<string, StoredPriceRow[]>>;
  changePrices(changesByPriceList: ReadonlyMap<string, PriceChange[]>): Promise<void>;
  isPriceListInUse(priceListId: string): Promise<boolean>;
  retirePriceList(priceListId: string): Promise<void>;
  assignPriceList(customerId: string, priceListId: string | null): Promise<void>;
  close?(): Promise<void>;
  findCompetingPrices(customers: ErpCustomer[], copiedPrices: CopiedPrices): Promise<CompetingPrice[]>;
}
