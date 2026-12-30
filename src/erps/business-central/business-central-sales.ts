import type { Day } from '../../days.ts';
import { chunk } from '../../concurrency.ts';
import { type CreditableLine, findCreditedLines } from '../credited-line.ts';
import type { ErpSales, SalesDocument, SalesFields, SalesPeriod, SoldLine } from '../erp.ts';

const documentsPerPage = 100;
const numbersPerRequest = 500;

type Call = <T>(procedure: string, request: unknown) => Promise<T>;
type Fields = Record<string, string>;

interface Line {
  line: number;
  no: string;
  quantity: number;
  amount: number;
  isItem: boolean;
  itemFields?: Fields;
}

interface InvoiceLine extends Line {
  /** Empty if the invoice wasn't made from an order. */
  orderNo: string;
  orderLine: number;
}

interface Document<T extends Line> {
  number: string;
  day: Day;
  currency: string;
  customer: string;
  customerFields: Fields;
  lines: T[];
}

interface Order extends Document<Line> {
  orderFields: Fields;
}

interface Invoice extends Document<InvoiceLine> {
  orderNo: string;
  orderDay: Day;
  orderFields: Fields;
}

interface CreditMemo extends Document<Line> {
  creditedInvoice: string;
}

interface CreditedLine extends Pick<Line, 'line' | 'no' | 'quantity' | 'amount'> {
  invoice: string;
}

function toLine({ customer, customerFields }: Document<Line>, line: Line, sign: number, orderFields: Fields): SoldLine {
  const { line: id, no, quantity, amount, isItem, itemFields } = line;
  return {
    id: String(id),
    customer,
    product: no || '-',
    isProduct: isItem,
    quantity: sign * quantity,
    amount: sign * amount,
    fields: { customer: customerFields, product: itemFields ?? {}, order: orderFields },
  };
}

function toInvoiceLine(invoice: Invoice, line: InvoiceLine): SoldLine {
  // The header holds the values of the line's order only if the invoice was made from this one order.
  const isOfHeader = invoice.orderNo === line.orderNo;
  return {
    ...toLine(invoice, line, 1, isOfHeader ? invoice.orderFields : {}),
    ...(line.orderNo !== '' && { orderLine: { document: line.orderNo, line: String(line.orderLine) } }),
    ...(line.orderNo !== '' && isOfHeader && invoice.orderDay !== '' && { orderDay: invoice.orderDay }),
  };
}

function toCreditable({ line, no, quantity, amount }: Pick<Line, 'line' | 'no' | 'quantity' | 'amount'>): CreditableLine {
  return { id: String(line), product: no, quantity, amount };
}

export class BusinessCentralSales implements ErpSales {
  readonly #call: Call;

  constructor(call: Call) {
    this.#call = call;
  }

  async *readOrders(period: SalesPeriod, fields: SalesFields): AsyncGenerator<SalesDocument[]> {
    for await (const orders of this.#readPages<Order>('ReadOrders', period, fields)) {
      yield orders
        .filter(({ day }) => day >= period.from)
        .map((order) => ({ number: order.number, day: order.day, currency: order.currency, lines: order.lines.map((line) => toLine(order, line, 1, order.orderFields)) }));
    }
  }

  async *readInvoices(period: SalesPeriod, fields: SalesFields): AsyncGenerator<SalesDocument[]> {
    for await (const invoices of this.#readPages<Invoice>('ReadInvoices', period, fields)) {
      yield invoices.map((invoice) => ({
        number: invoice.number,
        day: invoice.day,
        currency: invoice.currency,
        lines: invoice.lines.map((line) => toInvoiceLine(invoice, line)),
      }));
    }

    for await (const creditMemos of this.#readPages<CreditMemo>('ReadCreditMemos', period, fields)) {
      const invoiceLines = await this.#readInvoiceLines(creditMemos);
      yield creditMemos.map((creditMemo) => {
        const credits = creditMemo.lines.filter(({ isItem }) => isItem).map(toCreditable);
        const credited = findCreditedLines(credits, invoiceLines.get(creditMemo.creditedInvoice) ?? []);
        const lines = creditMemo.lines.map((line) => {
          const invoiceLine = credited.get(String(line.line));
          return {
            ...toLine(creditMemo, line, -1, {}),
            ...(invoiceLine !== undefined && { creditedInvoiceLine: { document: creditMemo.creditedInvoice, line: invoiceLine } }),
          };
        });
        return { number: creditMemo.number, day: creditMemo.day, currency: creditMemo.currency, lines };
      });
    }
  }

  async findDeletedOrders(numbers: string[]): Promise<{ number: string; isInvoiced: boolean }[]> {
    const deleted = [];
    for (const part of chunk(numbers, numbersPerRequest)) deleted.push(...(await this.#call<{ number: string; isInvoiced: boolean }[]>('FindDeletedOrders', { numbers: part })));
    return deleted;
  }

  async #readInvoiceLines(creditMemos: CreditMemo[]): Promise<Map<string, CreditableLine[]>> {
    const numbers = [...new Set(creditMemos.map(({ creditedInvoice }) => creditedInvoice).filter((number) => number !== ''))];
    if (numbers.length === 0) return new Map();
    const lines = await this.#call<CreditedLine[]>('ReadInvoiceLines', { numbers });
    const byInvoice = Map.groupBy(lines, ({ invoice }) => invoice);
    return new Map([...byInvoice].map(([number, ofInvoice]) => [number, ofInvoice.map(toCreditable)]));
  }

  async *#readPages<T extends Document<Line>>(procedure: string, { from, changedSince }: SalesPeriod, fields: SalesFields): AsyncGenerator<T[]> {
    for (let after = ''; ; ) {
      const { records, hasMore } = await this.#call<{ records: T[]; hasMore: boolean }>(procedure, {
        from,
        changedSince: changedSince?.toISOString() ?? '',
        after,
        limit: documentsPerPage,
        customerFields: fields.customer,
        itemFields: fields.product,
        orderFields: fields.order,
      });
      yield records;
      if (!hasMore) return;
      after = (records.at(-1) as T).number;
    }
  }
}
