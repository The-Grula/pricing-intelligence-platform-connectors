import { type Day, dayOf, toInstant } from '../../days.ts';
import { type CreditableLine, findCreditedLines } from '../credited-line.ts';
import type { ErpSales, SalesDocument, SalesFields, SalesPeriod, SoldLine } from '../erp.ts';
import { type Json, mergeSpecifications, type OdooRecord, readField, toSpecification } from './fields.ts';

const documentsPerPage = 200;
const customerPath = ['partner_id', 'commercial_partner_id'];

interface Reader {
  readPages(model: string, domain: unknown[], specification: Json, limit: number): AsyncIterable<OdooRecord[]>;
  getCompanyId(): Promise<number>;
  getTimeZone(): string;
}

interface Unit {
  factor: number;
}

interface Product extends OdooRecord {
  default_code: string | false;
  type: string;
  uom_id: Unit;
}

interface Partner extends OdooRecord {
  ref: string | false;
}

interface Order extends OdooRecord {
  name: string;
  date_order: string;
}

interface Line extends OdooRecord {
  display_type: string | false;
  price_subtotal: number;
  product_uom_id: Unit | false;
  is_downpayment: boolean;
  product_id: Product | false;
}

interface OrderLine extends Line {
  product_uom_qty: number;
  combo_item_id: number | false;
}

interface InvoiceLine extends Line {
  quantity: number;
  sale_line_ids: { id: number; combo_item_id: number | false; order_id: Order }[];
}

interface Document extends OdooRecord {
  name: string;
  state: string;
  currency_id: { name: string };
  partner_id: { commercial_partner_id: Partner };
}

interface OrderDocument extends Document, Order {
  order_line: OrderLine[];
}

interface Invoice extends Document {
  move_type: string;
  invoice_date: Day;
  reversed_entry_id: number | false;
  invoice_line_ids: InvoiceLine[];
}

const documentFields = ['name', 'state', 'currency_id.name', 'partner_id.commercial_partner_id.ref'];
const lineFields = ['display_type', 'price_subtotal', 'product_uom_id.factor', 'is_downpayment', 'product_id.default_code', 'product_id.type', 'product_id.uom_id.factor'];
const invoiceLineFields = [...lineFields, 'quantity', 'sale_line_ids.combo_item_id', 'sale_line_ids.order_id.name', 'sale_line_ids.order_id.date_order'];

function toMoment(instant: Date): string {
  return instant.toISOString().slice(0, 19).replace('T', ' ');
}

function toCode(code: string | false, id: number): string {
  return code || `#${id}`;
}

function readFields(record: Json, fields: string[]): Record<string, string> {
  const values = fields.map((field) => [field, readField(record, field)] as const);
  return Object.fromEntries(values.filter(([, found]) => found.length < 2).map(([field, found]) => [field, found[0] ?? '']));
}

function toBaseQuantity(quantity: number, unit: Unit | false, product: Product | false): number {
  return unit && product ? (quantity * unit.factor) / product.uom_id.factor : quantity;
}

function hasPriceListPrice({ product_id: product, is_downpayment: isDownPayment }: Line, isPartOfCombo: boolean): boolean {
  return product !== false && product.type === 'consu' && !isDownPayment && !isPartOfCombo;
}

function toCreditables({ invoice_line_ids: lines }: Invoice): CreditableLine[] {
  return lines.flatMap(({ id, product_id: product, quantity, price_subtotal: amount, sale_line_ids: orderLines }) => {
    const [orderLine] = orderLines.length === 1 ? orderLines : [];
    return product ? [{ id: String(id), product: String(product.id), quantity, amount, ...(orderLine && { orderLine: String(orderLine.id) }) }] : [];
  });
}

export class OdooSales implements ErpSales {
  readonly #reader: Reader;

  constructor(reader: Reader) {
    this.#reader = reader;
  }

  async *readOrders({ from, changedSince }: SalesPeriod, fields: SalesFields): AsyncGenerator<SalesDocument[]> {
    const domain = [
      ['company_id', '=', await this.#reader.getCompanyId()],
      ['date_order', '>=', toMoment(toInstant(from, '00:00:00', this.#reader.getTimeZone()))],
      ...toChangeCondition('order_line', changedSince),
    ];
    const specification = mergeSpecifications(
      toSpecification([...documentFields, 'date_order']),
      toSpecification(fields.customer, customerPath),
      toSpecification(fields.order),
      toSpecification([...lineFields, 'product_uom_qty', 'combo_item_id'], ['order_line']),
      toSpecification(fields.product, ['order_line', 'product_id']),
    );

    for await (const page of this.#reader.readPages('sale.order', domain, specification, documentsPerPage)) {
      yield (page as OrderDocument[]).map((order) => {
        const lines = order.order_line
          .filter(({ display_type: displayType }) => !displayType)
          .map((line) => toLine(order, line, { quantity: line.product_uom_qty, sign: 1, isPartOfCombo: line.combo_item_id !== false, order }, fields));
        return { ...toDocument(order), day: this.#toDay(order.date_order), lines: order.state === 'sale' ? lines : [] };
      });
    }
  }

  async *readInvoices({ from, changedSince }: SalesPeriod, fields: SalesFields): AsyncGenerator<SalesDocument[]> {
    const domain = [
      ['company_id', '=', await this.#reader.getCompanyId()],
      ['move_type', 'in', ['out_invoice', 'out_refund']],
      ['posted_before', '=', true],
      ['invoice_date', '>=', from],
      ...toChangeCondition('invoice_line_ids', changedSince),
    ];
    const specification = mergeSpecifications(
      toSpecification([...documentFields, 'move_type', 'invoice_date', 'reversed_entry_id']),
      toSpecification(fields.customer, customerPath),
      toSpecification(invoiceLineFields, ['invoice_line_ids']),
      toSpecification(fields.product, ['invoice_line_ids', 'product_id']),
      toSpecification(fields.order, ['invoice_line_ids', 'sale_line_ids', 'order_id']),
    );

    for await (const page of this.#reader.readPages('account.move', domain, specification, documentsPerPage)) {
      const invoices = page as Invoice[];
      const credited = await this.#readCredited(invoices);
      yield invoices.map((invoice) => {
        const creditedInvoice = credited.get(invoice.reversed_entry_id || 0);
        const creditedLines = creditedInvoice ? findCreditedLines(toCreditables(invoice), toCreditables(creditedInvoice)) : new Map<string, string>();
        const lines = invoice.invoice_line_ids
          .filter(({ display_type: displayType }) => displayType === 'product')
          .map((line) => {
            const creditedLine = creditedLines.get(String(line.id));
            return {
              ...this.#toInvoiceLine(invoice, line, fields),
              ...(creditedInvoice && creditedLine !== undefined && { creditedInvoiceLine: { document: creditedInvoice.name, line: creditedLine } }),
            };
          });
        return { ...toDocument(invoice), day: invoice.invoice_date, lines: invoice.state === 'posted' ? lines : [] };
      });
    }
  }

  async #readCredited(invoices: Invoice[]): Promise<Map<number, Invoice>> {
    const ids = [...new Set(invoices.flatMap(({ reversed_entry_id: id }) => id || []))];
    if (ids.length === 0) return new Map();
    const specification = mergeSpecifications(toSpecification(['name']), toSpecification(invoiceLineFields, ['invoice_line_ids']));
    const pages = await Array.fromAsync(this.#reader.readPages('account.move', [['id', 'in', ids]], specification, documentsPerPage));
    return new Map((pages.flat() as Invoice[]).map((invoice) => [invoice.id, invoice]));
  }

  #toInvoiceLine(invoice: Invoice, line: InvoiceLine, fields: SalesFields): SoldLine {
    // A line that bills several order lines has no single order it could be compared with.
    const [orderLine] = line.sale_line_ids.length === 1 ? line.sale_line_ids : [];
    const isCreditNote = invoice.move_type === 'out_refund';
    const isPartOfCombo = line.sale_line_ids.some(({ combo_item_id: comboItem }) => comboItem !== false);

    return {
      ...toLine(invoice, line, { quantity: line.quantity, sign: isCreditNote ? -1 : 1, isPartOfCombo, order: orderLine?.order_id }, fields),
      ...(orderLine && { orderDay: this.#toDay(orderLine.order_id.date_order) }),
      ...(orderLine && !isCreditNote && { orderLine: { document: orderLine.order_id.name, line: String(orderLine.id) } }),
    };
  }

  #toDay(moment: string): Day {
    return dayOf(new Date(`${moment.replace(' ', 'T')}Z`), this.#reader.getTimeZone());
  }
}

function toDocument({ name, currency_id: currency }: Document): Pick<SalesDocument, 'number' | 'currency'> {
  return { number: name, currency: currency.name };
}

interface LineDetails {
  quantity: number;
  sign: number;
  isPartOfCombo: boolean;
  order: Order | undefined;
}

function toLine(document: Document, line: Line, { quantity, sign, isPartOfCombo, order }: LineDetails, fields: SalesFields): SoldLine {
  const { product_id: product } = line;
  const customer = document.partner_id.commercial_partner_id;

  return {
    id: String(line.id),
    customer: toCode(customer.ref, customer.id),
    product: product ? toCode(product.default_code, product.id) : '-',
    isProduct: hasPriceListPrice(line, isPartOfCombo),
    quantity: sign * toBaseQuantity(quantity, line.product_uom_id, product),
    amount: sign * line.price_subtotal,
    fields: {
      customer: readFields(customer, fields.customer),
      product: product ? readFields(product, fields.product) : {},
      order: order ? readFields(order, fields.order) : {},
    },
  };
}

function toChangeCondition(lines: string, changedSince: Date | undefined): unknown[] {
  if (!changedSince) return [];
  const moment = toMoment(changedSince);
  return ['|', ['write_date', '>=', moment], [`${lines}.write_date`, '>=', moment]];
}
