import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../../src/cli.ts';
import type { CopyReport } from '../../src/connector.ts';
import { apiUrl, environmentId, readToken } from './grula.ts';

export interface Result {
  exitCode: number;
  output: string;
  error: string;
}

export class ConnectorFolder {
  readonly folder = mkdtempSync(join(tmpdir(), 'grula-erp-'));
  readonly #env: Record<string, string | undefined>;
  dayOffset = 0;

  constructor(config: Record<string, unknown>, secrets: Record<string, string | undefined>) {
    this.#env = { GRULA_TOKEN: readToken(), ...secrets };
    this.configure(config);
  }

  configure(config: Record<string, unknown>): void {
    writeFileSync(join(this.folder, 'connector.json'), JSON.stringify({ grula: { url: apiUrl, environmentId }, ...config }));
  }

  get report(): CopyReport {
    return JSON.parse(readFileSync(join(this.folder, 'report.json'), 'utf8')) as CopyReport;
  }

  async run(...args: string[]): Promise<Result> {
    let output = '';
    let error = '';
    const exitCode = await run([...args, '--folder', this.folder], {
      env: this.#env,
      now: () => new Date(Date.now() + this.dayOffset * 86_400_000),
      sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
      writeOutput: (text) => (output += text),
      writeError: (text) => (error += text),
    });
    return { exitCode, output, error };
  }
}
