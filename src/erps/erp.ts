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

/** Names of fields whose values are needed, by the record they belong to. */
export type SalesFields = Record<'customer' | 'product' | 'order', string[]>;

export interface DocumentLine {
  document: string;
  line: string;
}

export interface SoldLine {
  /** Stays the same when the document is changed. */
  id: string;
  customer: string;
  product: string;
  /** False for freight, services, down payments, separate discounts and everything else that has no price in a price list. */
  isProduct: boolean;
  /** In the product's base unit. Negative on a credit note. */
  quantity: number;
  /** For the whole line after all discounts, without tax. Negative on a credit note. */
  amount: number;
  /** A field with several values is missing. */
  fields: Record<keyof SalesFields, Record<string, string>>;
  orderLine?: DocumentLine;
  orderDay?: Day;
  creditedInvoiceLine?: DocumentLine;
}

export interface SalesDocument {
  number: string;
  day: Day;
  currency: string;
  /** Empty if the order was cancelled, or the document taken back. */
  lines: SoldLine[];
}

export interface SalesPeriod {
  from: Day;
  /** Only documents changed since then. */
  changedSince?: Date;
}

/** Confirmed orders, posted invoices and credit notes. Reads only. */
export interface ErpSales {
  readOrders(period: SalesPeriod, fields: SalesFields): AsyncIterable<SalesDocument[]>;
  readInvoices(period: SalesPeriod, fields: SalesFields): AsyncIterable<SalesDocument[]>;
  /** For an ERP that deletes orders once they are invoiced, and also when they are cancelled. */
  findDeletedOrders?(numbers: string[]): Promise<{ number: string; isInvoiced: boolean }[]>;
}

export interface Erp {
  readonly name: string;
  readonly identity: string;
  readonly customerPrices?: CustomerPrices;
  readonly sales?: ErpSales;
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
