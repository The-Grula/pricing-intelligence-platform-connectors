import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { run } from '../src/cli.ts';
import { readConfig } from '../src/config.ts';
import type { Runtime } from '../src/runtime.ts';
import { StateFile, withLock } from '../src/state.ts';

const now = new Date('2026-12-29T08:00:00Z');
let folder: string;
let error = '';
let output = '';

const runtime = (sleep: Runtime['sleep'] = () => Promise.resolve()): Runtime => ({
  env: {},
  now: () => now,
  sleep,
  writeOutput: (text) => (output += text),
  writeError: (text) => (error += text),
});

const valid = {
  grula: { environmentId: 'e' },
  erp: { type: 'odoo', url: 'https://odoo.example/', database: 'd' },
  timeZone: 'Europe/Warsaw',
  drivers: { Product: { product: 'default_code' } },
};

function read(changes: Record<string, unknown>): ReturnType<typeof readConfig> {
  writeFileSync(join(folder, 'connector.json'), JSON.stringify({ ...valid, ...changes }));
  return readConfig(folder, now);
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'grula-erp-'));
  error = '';
  output = '';
});

afterEach(() => rmSync(folder, { recursive: true }));

test('reads a small configuration', () => {
  const config = read({});
  assert.equal(config.grula.url, 'https://api.grula.net');
  assert.equal(config.erp.url, 'https://odoo.example');
});

test('explains what is wrong in the configuration', () => {
  const wrong: [Record<string, unknown>, RegExp][] = [
    [{ grula: { environmentId: 'e', url: 'http://grula.example' } }, /must start with https/],
    [{ erp: { type: 'sage' } }, /must be one of odoo, businessCentral, sapBusinessOne/],
    [{ erp: { type: 'odoo', url: 'https://odoo.example' } }, /"erp.database" is missing/],
    [{ erp: { ...valid.erp, passwort: 'x' } }, /unknown setting "passwort"/],
    [{ erp: { type: 'businessCentral', company: 'CRONUS' } }, /"tenantId" and "environment"/],
    [{ timeZone: 'Warsaw' }, /doesn't exist/],
    [{ timeZone: 'Pacific/Kiritimati' }, /too far from UTC/],
    [{ drivers: { Client: { customer: 'ref' } } }, /at least one driver must come from a product/],
    [{ drivers: { Product: { product: 'a', customer: 'b' } } }, /needs exactly one/],
    [{ drivers: { Product: { order: 'name' } } }, /needs exactly one/],
    [{ sales: { drivers: { Delivery: { order: '' } } } }, /driver "Delivery" needs exactly one of .*"order"/],
    [{ sales: {} }, /"sales.drivers" is missing/],
    [{ extra: 1 }, /unknown setting "extra"/],
  ];

  for (const [changes, message] of wrong) assert.throws(() => read(changes), message);
});

test('a time zone that is too far from UTC in summer only is refused in winter too', () => {
  writeFileSync(join(folder, 'connector.json'), JSON.stringify({ ...valid, timeZone: 'Pacific/Auckland' }));
  assert.throws(() => readConfig(folder, new Date('2026-07-01T08:00:00Z')), /too far from UTC/);
});

test('commands refuse options that are not theirs', async () => {
  for (const [args, message] of [
    [['sync'], /no command "sync"/],
    [['preview', '--yes'], /has no option --yes/],
    [['copy', '--every', 'soon'], /whole number of minutes/],
    [['copy', 'now'], /Unexpected "now"/],
    [['copy', '--fast'], /--fast/],
  ] as const) {
    error = '';
    assert.equal(await run([...args], runtime()), 2);
    assert.match(error, message);
  }

  assert.equal(await run([], runtime()), 0);
  assert.match(output, /switch-over/);
});

test('a missing token is named', async () => {
  read({});
  assert.equal(await run(['preview', '--folder', folder], runtime()), 2);
  assert.match(error, /environment variable ODOO_API_KEY is missing/);
});

test('the state belongs to one ERP company', () => {
  const states = new StateFile(folder, 'Odoo A');
  states.save();
  assert.throws(() => new StateFile(folder, 'Odoo B'), /belongs to Odoo A/);
  writeFileSync(join(folder, 'state.json'), '{"erp"');
  assert.throws(() => new StateFile(folder, 'Odoo A'), /damaged/);
});

test('two runs in one folder wait for each other', async () => {
  const events: string[] = [];
  let finishFirst = (): void => undefined;
  const first = withLock(folder, runtime(), async () => {
    events.push('first starts');
    await new Promise<void>((resolve) => (finishFirst = resolve));
    events.push('first ends');
  });
  const second = withLock(
    folder,
    runtime(async () => {
      finishFirst();
      await first;
    }),
    async () => void events.push('second starts'),
  );
  await second;
  assert.deepEqual(events, ['first starts', 'first ends', 'second starts']);
  assert.ok(!existsSync(join(folder, 'lock')));
});

test('a lock left behind by a crash expires', async () => {
  const lock = join(folder, 'lock');
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 300_000);
  utimesSync(lock, old, old);
  assert.equal(await withLock(folder, runtime(() => Promise.reject(new Error('waited'))), () => Promise.resolve('done')), 'done');
});
