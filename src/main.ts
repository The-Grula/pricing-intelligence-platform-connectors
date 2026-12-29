#!/usr/bin/env node
import { writeSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { run } from './cli.ts';

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => process.exit(0));
}

process.exitCode = await run(process.argv.slice(2), {
  env: process.env,
  now: () => new Date(),
  sleep: async (milliseconds) => {
    await sleep(milliseconds);
  },
  writeOutput: (text) => {
    process.stdout.write(text);
  },
  writeError: (text) => {
    writeSync(2, text);
  },
});
