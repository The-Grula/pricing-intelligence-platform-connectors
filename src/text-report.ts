import type { CopyReport, LeftOut, SalesReport } from './connector.ts';

const maxLines = 10;

function listSome(title: string, lines: string[]): string[] {
  if (lines.length === 0) return [];
  const rest = lines.length - maxLines;
  return ['', `${title} (${lines.length}):`, ...lines.slice(0, maxLines).map((line) => `  ${line}`), ...(rest > 0 ? [`  … and ${rest} more in report.json`] : [])];
}

function describeLeftOut({ code, reason }: LeftOut): string {
  return `${code}: ${reason}`;
}

function describePeriod(from: string, to: string | null): string {
  return to === null ? `from ${from}` : `from ${from} to ${to}`;
}

export function summarize(report: CopyReport): string {
  const priced = report.priceLists.reduce((sum, { pricedProducts }) => sum + pricedProducts, 0);
  const changed = report.priceLists.reduce((sum, { changedProducts }) => sum + changedProducts, 0);
  const extras = [
    report.missing.length > 0 && `${report.missing.length} Missing Prices`,
    report.notCopied.length > 0 && `${report.notCopied.length} prices the ERP can’t hold`,
    report.unmatched.length > 0 && `${report.unmatched.length} Unmatched Values`,
    report.competing.length > 0 && `${report.competing.length} Competing Prices`,
    report.movedCustomers.length > 0 && `${report.movedCustomers.length} customers moved`,
    report.takenBackCustomers.length > 0 && `${report.takenBackCustomers.length} customers taken off by hand`,
  ].filter((extra) => extra !== false);
  return [`Pricing Version ${report.pricingVersion}: ${report.priceLists.length} price lists, ${priced} prices today, ${changed} products changed`, ...extras].join(', ');
}

export function describeSales({ orders, invoices }: SalesReport): string {
  const withdrawn = orders.withdrawn + invoices.withdrawn;
  const tooOld = orders.tooOld + invoices.tooOld;
  const extras = [
    withdrawn > 0 && `${withdrawn} documents without confirmed lines`,
    tooOld > 0 && `${tooOld} lines left out because they are older than 13 months`,
  ].filter((extra) => extra !== false);
  return [
    `Sent ${orders.lines} lines of ${orders.documents} orders, and ${invoices.lines} lines of ${invoices.documents} invoices and credit notes`,
    `${orders.changed + invoices.changed} lines were new or changed`,
    ...extras,
  ].join(', ');
}

export function describeReport(report: CopyReport): string {
  return [
    `${report.erp}, ${report.day}`,
    summarize(report),
    ...listSome(
      'Price lists',
      report.priceLists.map(
        ({ name, customers, pricedProducts, changedProducts, isNew }) =>
          `${name}${isNew ? ' (new)' : ''}: ${customers.length} customers, ${pricedProducts} products priced, ${changedProducts} changed`,
      ),
    ),
    ...listSome(
      'Disappearing prices',
      report.priceLists.flatMap(({ name, disappearing }) => disappearing.map((product) => `${product} in ${name}`)),
    ),
    ...listSome(
      'Missing Prices',
      report.missing.map(({ priceList, product, from, to, reason }) => `${product} in ${priceList} ${describePeriod(from, to)}: ${reason}`),
    ),
    ...listSome(
      'Unmatched Values',
      report.unmatched.map(({ driver, value, source, codes }) => `${driver} "${value}" of ${source} ${codes.slice(0, 3).join(', ')}${codes.length > 3 ? ', …' : ''}`),
    ),
    ...listSome(
      'Competing Prices',
      report.competing.map(({ customer, product, description }) => `${customer}, ${product}: ${description}`),
    ),
    ...listSome('Prices the ERP can’t hold', report.notCopied.map(describeLeftOut)),
    ...listSome('Customers left out', report.leftOutCustomers.map(describeLeftOut)),
    ...listSome('Products left out', report.leftOutProducts.map(describeLeftOut)),
    ...listSome('Customers moved to another Price Group', report.movedCustomers),
    ...listSome('Customers whose price list was changed by hand, so they are no longer switched over', report.takenBackCustomers),
    ...listSome('Price lists no longer needed', report.retiredPriceLists),
    '',
    `${report.notSwitchedCustomers.length} customers are not switched over.`,
    '',
  ].join('\n');
}
