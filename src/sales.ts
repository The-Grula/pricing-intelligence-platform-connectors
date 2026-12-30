import { chunk } from './concurrency.ts';
import type { Config, SalesDriverMapping } from './config.ts';
import type { DocumentLine, SalesDocument, SalesFields, SoldLine } from './erps/erp.ts';
import type { GrulaClient, SalesLine, SalesStep } from './grula/client.ts';
import { readDriverNames } from './grula/rulebook.ts';

/** The most Grula takes in one request. */
const maxLines = 1000;
const priceDecimals = 6;

export interface StepReport {
  documents: number;
  withdrawn: number;
  lines: number;
  changed: number;
  tooOld: number;
}

export interface SalesDriver {
  /** What Grula's rules call it. */
  names: string[];
  mapping: Exclude<SalesDriverMapping, { leaveOut: true }>;
}

export async function readSalesDrivers(client: GrulaClient, { drivers, sales }: Config): Promise<SalesDriver[]> {
  const mappings = Object.entries<SalesDriverMapping>({ ...drivers, ...sales?.drivers });
  const names = await readDriverNames(client, mappings.map(([name]) => name));
  return mappings.flatMap(([name, mapping]) => ('leaveOut' in mapping ? [] : [{ names: names.get(name) as string[], mapping }]));
}

export function getSalesFields(drivers: SalesDriver[]): SalesFields {
  const fieldsOf = (source: keyof SalesFields): string[] => [...new Set(drivers.flatMap(({ mapping }) => (mapping as Record<string, string | undefined>)[source] ?? []))];
  return { customer: fieldsOf('customer'), product: fieldsOf('product'), order: fieldsOf('order') };
}

/** An empty value tells Grula that there is none. A value that isn't known is left out, and Grula then says that it is missing. */
function readDrivers(drivers: SalesDriver[], { fields }: SoldLine): SalesLine['drivers'] {
  return drivers.flatMap(({ names, mapping }) => {
    const [source, field] = Object.entries(mapping)[0] as [keyof SalesFields | 'value', string];
    const value = source === 'value' ? field : fields[source][field];
    return value === undefined ? [] : names.map((name) => ({ name, value }));
  });
}

export function toSalesLine(drivers: SalesDriver[], { number, day, currency }: SalesDocument, line: SoldLine): SalesLine {
  const { id, customer, product, isProduct, amount, orderLine, orderDay, creditedInvoiceLine } = line;
  // Grula takes no negative prices. A discount with a line of its own has a negative quantity instead.
  const quantity = amount === 0 ? line.quantity : Math.sign(amount) * Math.abs(line.quantity);
  const netPrice = quantity === 0 ? 0 : Number((amount / quantity).toFixed(priceDecimals));
  const toOrigin = (origin: DocumentLine): SalesLine['origin'] => ({ step: 'ErpOrder', ...origin });

  return {
    document: number,
    line: id,
    customer,
    product,
    documentDate: day,
    quantity,
    currencyThreeLetterCode: currency,
    netPrice,
    drivers: readDrivers(drivers, line),
    isProduct,
    ...(orderDay !== undefined && { orderDate: orderDay }),
    ...(orderLine && { origin: toOrigin(orderLine) }),
    ...(creditedInvoiceLine && quantity < 0 && { creditedInvoice: creditedInvoiceLine }),
  };
}

/** Sends whole documents, as many as fit into one request. Without any, it still tells Grula that the ERP is connected. */
export async function sendDocuments(
  client: GrulaClient,
  step: SalesStep,
  drivers: SalesDriver[],
  pages: AsyncIterable<SalesDocument[]>,
): Promise<StepReport> {
  const report: StepReport = { documents: 0, withdrawn: 0, lines: 0, changed: 0, tooOld: 0 };
  let lines: SalesLine[] = [];
  let documents: string[] = [];
  let hasSent = false;

  const send = async (): Promise<void> => {
    const { changedCount, tooOldCount } = await client.sendSalesLines(step, lines, documents);
    report.lines += lines.length;
    report.changed += changedCount;
    report.tooOld += tooOldCount;
    [lines, documents, hasSent] = [[], [], true];
  };

  for await (const page of pages) {
    for (const document of page) {
      const added = document.lines.map((line) => toSalesLine(drivers, document, line));
      report[added.length > 0 ? 'documents' : 'withdrawn'] += 1;
      if (documents.length === maxLines || lines.length + added.length > maxLines) await send();

      if (added.length > maxLines) {
        // It takes several requests, so none of them can say that these are all lines of the document.
        for (lines of chunk(added, maxLines)) await send();
        continue;
      }

      lines.push(...added);
      documents.push(document.number);
    }
  }

  if (lines.length > 0 || documents.length > 0 || !hasSent) await send();
  return report;
}
