import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Connector, type CopyReport, type CustomerSelection } from './connector.ts';
import { addDays, type Day } from './days.ts';
import { ConnectorError, ExitCode, invalidInput } from './errors.ts';
import type { Runtime } from './runtime.ts';
import { withLock } from './state.ts';
import { describeReport, describeSales, summarize } from './text-report.ts';

const help = `Copies prices from Grula into the price lists of an ERP, and sends the prices of orders and invoices to Grula.

Usage: grula-erp <command> [options]

Commands
  check          Check the connection to both systems, and write, read back and remove one price
  preview        Show what a copy would change
  copy           Copy the prices once, or again and again with --every
  switch-over    Make customers use their copied price list
  hand-back      Give customers the price list back they had before
  create-values  Add customers and products to Grula that it doesn't know yet
  send-sales     Send confirmed orders and posted invoices to Grula's sales checks. Changes nothing in the ERP

Options
  --folder <path>         Folder with connector.json, state.json and report.json (default: the current one)
  --every <minutes>       copy, send-sales: look for changes every so many minutes, and don't stop
  --from <day>            send-sales: start with documents of this day, such as 2026-01-31. At most 13 months ago
  --accept-missing        copy: go on although more than 5% of a list's prices would disappear
  --customer <code>       switch-over, hand-back: a customer, can be repeated
  --all                   switch-over, hand-back: all customers
  --yes                   switch-over, hand-back, create-values: make the change instead of showing it

Environment variables: GRULA_TOKEN, and for the ERP ODOO_API_KEY, BC_CLIENT_ID and BC_CLIENT_SECRET, or SAP_PASSWORD.
`;

const optionTypes = {
  folder: { type: 'string', default: '.' },
  every: { type: 'string' },
  from: { type: 'string' },
  'accept-missing': { type: 'boolean', default: false },
  customer: { type: 'string', multiple: true, default: [] as string[] },
  all: { type: 'boolean', default: false },
  yes: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
} as const;

const optionsByCommand: Record<string, string[]> = {
  check: [],
  preview: [],
  copy: ['every', 'accept-missing'],
  'switch-over': ['customer', 'all', 'yes'],
  'hand-back': ['customer', 'all', 'yes'],
  'create-values': ['yes'],
  'send-sales': ['every', 'from'],
};

type Values = ReturnType<typeof parse>['values'];

function parse(args: string[]) {
  try {
    return parseArgs({ args, options: optionTypes, allowPositionals: true, tokens: true });
  } catch (error) {
    throw invalidInput((error as Error).message);
  }
}

function readSelection({ customer, all }: Values): CustomerSelection {
  if (all === customer.length > 0) throw invalidInput('Name the customers with --customer, or use --all.');
  return { codes: customer, all };
}

function readInterval(minutes: string): number {
  const value = Number(minutes);
  if (!Number.isInteger(value) || value < 1 || value > 1440) throw invalidInput('--every needs a whole number of minutes from 1 to 1440.');
  return value * 60_000;
}

function readDay(day: string): Day {
  const isDay = /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day)) && addDays(day, 0) === day;
  if (!isDay) throw invalidInput('--from needs a day such as 2026-01-31.');
  return day;
}

function describeList(title: string, lines: string[]): string {
  return `${title} (${lines.length}):\n${lines.map((line) => `  ${line}\n`).join('')}`;
}

async function useConnector<T>(folder: string, runtime: Runtime, work: (connector: Connector) => Promise<T>): Promise<T> {
  const connector = new Connector(folder, runtime);

  try {
    return await work(connector);
  } finally {
    await connector.close();
  }
}

type Log = (text: string) => void;

async function repeat(folder: string, interval: number, runtime: Runtime, work: (connector: Connector, log: Log, isFirst: boolean) => Promise<void>): Promise<never> {
  const log = (text: string): void => runtime.writeOutput(`${runtime.now().toISOString()} ${text}\n`);

  log(`Looking for changes every ${interval / 60_000} minutes.`);

  for (let isFirst = true; ; isFirst = false) {
    try {
      await withLock(folder, runtime, () => useConnector(folder, runtime, (connector) => work(connector, log, isFirst)));
    } catch (error) {
      if (!(error instanceof ConnectorError)) throw error;
      runtime.writeError(`${runtime.now().toISOString()} ${error.message}\n`);
    }

    await runtime.sleep(interval);
  }
}

async function logWarnings(connector: Connector, log: Log): Promise<void> {
  for (const warning of await connector.findWarnings()) log(`Warning: ${warning}`);
}

function keepReport(folder: string, report: CopyReport): void {
  writeFileSync(join(folder, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
}

async function runOnConnector(command: string, values: Values, connector: Connector, folder: string): Promise<string> {
  switch (command) {
    case 'check': {
      const { customers, products, unmatched } = await connector.check();
      return (
        `Both systems answer. ${customers} customers and ${products} products are chosen, and Grula doesn't know ${unmatched} of their values.\n` +
        `${connector.erp.name} stored a test price correctly. It was removed again.\n`
      );
    }
    case 'preview':
    case 'copy': {
      const report = command === 'preview' ? await connector.preview() : await connector.copy(values['accept-missing']);
      keepReport(folder, report);
      return describeReport(report);
    }
    case 'switch-over': {
      const { switchable, refused } = await connector.switchOver(readSelection(values), values.yes);
      return (
        describeList(values.yes ? 'Switched over' : 'Would be switched over', switchable.map(({ code, name }) => `${code} ${name}`)) +
        describeList('Not switched over', refused.map(({ code, reason }) => `${code}: ${reason}`))
      );
    }
    case 'hand-back': {
      const { handedBack, takenBack } = await connector.handBack(readSelection(values), values.yes);
      return (
        describeList(values.yes ? 'Handed back' : 'Would be handed back', handedBack) +
        describeList('Left alone, because someone changed the price list by hand', takenBack)
      );
    }
    case 'send-sales':
      return `${describeSales(await connector.sendSales(values.from === undefined ? undefined : readDay(values.from)))}.\n`;
    default: {
      const created = await connector.createValues(values.yes);
      return describeList(values.yes ? 'Added to Grula' : 'Would be added to Grula', created.map(({ driver, value }) => `${driver}: ${value}`));
    }
  }
}

async function runCommand(command: string, values: Values, runtime: Runtime): Promise<void> {
  const folder = resolve(values.folder);
  const isConfirmable = optionsByCommand[command]?.includes('yes');
  const changesErp = isConfirmable ? values.yes : command !== 'preview';

  if (command === 'copy' && values.every !== undefined) {
    return repeat(folder, readInterval(values.every), runtime, async (connector, log, isFirst) => {
      if (!(await connector.isCopyNeeded())) return;
      const report = await connector.copy(isFirst && values['accept-missing']);
      keepReport(folder, report);
      log(summarize(report));
      await logWarnings(connector, log);
    });
  }

  if (command === 'send-sales' && values.every !== undefined) {
    let from = values.from === undefined ? undefined : readDay(values.from);

    return repeat(folder, readInterval(values.every), runtime, async (connector, log) => {
      const report = await connector.sendSales(from);
      from = undefined;
      if (report.orders.changed + report.invoices.changed > 0) log(describeSales(report));
      await logWarnings(connector, log);
    });
  }

  const execute = (): Promise<void> =>
    useConnector(folder, runtime, async (connector) => {
      runtime.writeOutput(await runOnConnector(command, values, connector, folder));
      if (isConfirmable && !values.yes) runtime.writeOutput('Nothing was changed. Add --yes to do it.\n');
      for (const warning of await connector.findWarnings()) runtime.writeError(`Warning: ${warning}\n`);
    });

  return changesErp ? withLock(folder, runtime, execute) : execute();
}

export async function run(args: string[], runtime: Runtime): Promise<number> {
  try {
    const { values, positionals, tokens } = parse(args);
    const [command, ...rest] = positionals;

    if (values.help || command === undefined) {
      runtime.writeOutput(help);
      return ExitCode.Success;
    }

    const allowed = optionsByCommand[command];
    if (!allowed) throw invalidInput(`There is no command "${command}". Run "grula-erp --help".`);
    if (rest.length > 0) throw invalidInput(`Unexpected "${rest[0]}".`);
    const wrong = tokens.find((token) => token.kind === 'option' && token.name !== 'folder' && !allowed.includes(token.name));
    if (wrong?.kind === 'option') throw invalidInput(`"${command}" has no option --${wrong.name}.`);
    await runCommand(command, values, runtime);
    return ExitCode.Success;
  } catch (error) {
    if (!(error instanceof ConnectorError)) throw error;
    runtime.writeError(`${error.message}\n`);
    return error.exitCode;
  }
}
