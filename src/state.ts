import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Day } from './days.ts';
import { invalidInput, stopped } from './errors.ts';
import type { Runtime } from './runtime.ts';

export interface SwitchedCustomer {
  code: string;
  previousPriceList: string | null;
  /** Two entries while the customer is being moved, because a run can end in between. */
  assignedPriceLists: string[];
  /** Products with a special price of this customer that the connector wrote. */
  pricedProducts?: string[];
}

export interface State {
  erp: string;
  customers: Record<string, SwitchedCustomer>;
  lastCopy?: { pricingVersion: number; day: Day; config: string };
  sales?: {
    /** Documents before this day are never sent. */
    firstDay: Day;
    sentUntil: string;
    drivers: string;
    /** Only for an ERP that deletes orders. */
    openOrders?: string[];
  };
}

const lockExpiryMilliseconds = 120_000;
const lockRefreshMilliseconds = 30_000;
const lockPollMilliseconds = 1_000;
const maxLockWaitMilliseconds = 1_800_000;

export class StateFile {
  readonly #file: string;
  readonly state: State;

  constructor(folder: string, erp: string) {
    this.#file = join(folder, 'state.json');
    this.state = this.#read() ?? { erp, customers: {} };

    if (this.state.erp !== erp) {
      throw invalidInput(`${this.#file} belongs to ${this.state.erp}, but connector.json names ${erp}. Use another folder for another ERP company.`);
    }
  }

  save(): void {
    const temporary = `${this.#file}.new`;
    writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`);
    renameSync(temporary, this.#file);
  }

  #read(): State | undefined {
    let text: string;

    try {
      text = readFileSync(this.#file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }

    try {
      return JSON.parse(text) as State;
    } catch {
      throw invalidInput(`${this.#file} is damaged. It holds the price lists customers had before, so restore it from a backup.`);
    }
  }
}

export async function withLock<T>(folder: string, runtime: Runtime, work: () => Promise<T>): Promise<T> {
  const file = join(folder, 'lock');
  mkdirSync(folder, { recursive: true });

  for (let waited = 0; !tryToLock(file); waited += lockPollMilliseconds) {
    if (waited >= maxLockWaitMilliseconds) throw stopped('Another run of the connector is still going on in this folder.');
    if (waited === 0) runtime.writeError('Waiting for another run of the connector to finish.\n');
    await runtime.sleep(lockPollMilliseconds);
  }

  const release = (): void => rmSync(file, { force: true });
  const refresh = setInterval(() => utimesSync(file, new Date(), new Date()), lockRefreshMilliseconds);
  process.once('exit', release);

  try {
    return await work();
  } finally {
    clearInterval(refresh);
    process.removeListener('exit', release);
    release();
  }
}

function tryToLock(file: string): boolean {
  try {
    if (Date.now() - statSync(file).mtimeMs > lockExpiryMilliseconds) rmSync(file, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  try {
    closeSync(openSync(file, 'wx'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}
