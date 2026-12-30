import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dayOf, noonOf } from './days.ts';
import { invalidInput } from './errors.ts';

export type DriverMapping = { customer: string } | { product: string } | { value: string } | { leaveOut: true };

export type SalesDriverMapping = DriverMapping | { order: string };

export interface OdooConfig {
  type: 'odoo';
  url: string;
  database: string;
  companyId?: number;
}

export interface BusinessCentralConfig {
  type: 'businessCentral';
  url?: string;
  tenantId?: string;
  environment?: string;
  company: string;
}

export interface SapBusinessOneConfig {
  type: 'sapBusinessOne';
  url: string;
  companyDatabase: string;
  user: string;
}

export type ErpConfig = OdooConfig | BusinessCentralConfig | SapBusinessOneConfig;

export interface Config {
  grula: { url: string; environmentId: string };
  erp: ErpConfig;
  timeZone: string;
  customers: { filter?: unknown };
  products: { filter?: unknown };
  drivers: Record<string, DriverMapping>;
  /** What is different for the lines of orders and invoices. */
  sales?: { drivers: Record<string, SalesDriverMapping> };
}

type Json = Record<string, unknown>;

const configFile = 'connector.json';

const erpSettings = {
  odoo: { required: ['url', 'database'], optional: ['companyId'] },
  businessCentral: { required: ['company'], optional: ['url', 'tenantId', 'environment'] },
  sapBusinessOne: { required: ['url', 'companyDatabase', 'user'], optional: [] },
} as const;

function fail(message: string): never {
  throw invalidInput(`${configFile}: ${message}`);
}

function readObject(parent: Json, name: string, required: readonly string[], optional: readonly string[] = []): Json {
  const value = parent[name];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`"${name}" must be an object.`);
  const unknown = Object.keys(value).find((key) => !required.includes(key) && !optional.includes(key));
  if (unknown) fail(`"${name}" has an unknown setting "${unknown}".`);
  const missing = required.find((key) => (value as Json)[key] === undefined || (value as Json)[key] === '');
  if (missing) fail(`"${name}.${missing}" is missing.`);
  return value as Json;
}

export function isEncrypted(url: string): boolean {
  const { protocol, hostname } = new URL(url);
  return protocol === 'https:' || ['localhost', '127.0.0.1', 'host.docker.internal'].includes(hostname);
}

function readUrl(value: unknown, name: string): string {
  if (typeof value !== 'string' || !URL.canParse(value) || !/^https?:/.test(value)) fail(`"${name}" must be an https address.`);
  return value.replace(/\/$/, '');
}

function readGrulaUrl(value: unknown): string {
  const url = readUrl(value, 'grula.url');
  if (!isEncrypted(url)) fail('"grula.url" must start with https://, because the token is sent there.');
  return url;
}

function readErp(root: Json): ErpConfig {
  const type = (root.erp as Json | undefined)?.type as keyof typeof erpSettings;
  if (!Object.hasOwn(erpSettings, String(type))) fail(`"erp.type" must be one of ${Object.keys(erpSettings).join(', ')}.`);
  const erp = readObject(root, 'erp', ['type', ...erpSettings[type].required], erpSettings[type].optional);
  const texts = Object.entries(erp).filter(([name]) => name !== 'companyId');
  const wrong = texts.find(([, value]) => typeof value !== 'string');
  if (wrong) fail(`"erp.${wrong[0]}" must be a text.`);
  if (erp.companyId !== undefined && !Number.isInteger(erp.companyId)) fail('"erp.companyId" must be a whole number.');
  if (type === 'businessCentral' && !erp.url && !(erp.tenantId && erp.environment)) {
    fail('"erp" needs "tenantId" and "environment" for Business Central online, or "url" for on-premises.');
  }

  return { ...erp, ...(erp.url !== undefined && { url: readUrl(erp.url, 'erp.url') }) } as unknown as ErpConfig;
}

function readMappings(drivers: unknown, name: string, sources: Record<string, string>): Json {
  if (typeof drivers !== 'object' || drivers === null || Object.keys(drivers).length === 0) fail(`"${name}" must say where the value of each driver comes from.`);
  const forms = Object.entries(sources).map(([source, value]) => `{"${source}": "${value}"}`);

  for (const [driver, mapping] of Object.entries(drivers)) {
    const entries = Object.entries((mapping ?? {}) as Json);
    const [kind, value] = entries[0] ?? [];
    const isText = typeof value === 'string' && value !== '';
    const isValid = entries.length === 1 && ((Object.hasOwn(sources, kind ?? '') && isText) || (kind === 'leaveOut' && value === true));
    if (!isValid) fail(`driver "${driver}" needs exactly one of ${forms.join(', ')} or {"leaveOut": true}.`);
  }

  return drivers as Json;
}

const copySources = { customer: 'field', product: 'field', value: 'text' };

function readDrivers(root: Json): Record<string, DriverMapping> {
  const drivers = readMappings(root.drivers, 'drivers', copySources) as Record<string, DriverMapping>;
  if (!Object.values(drivers).some((mapping) => 'product' in mapping)) fail('at least one driver must come from a product field.');
  return drivers;
}

function readSales(root: Json): Config['sales'] {
  const { drivers } = readObject(root, 'sales', ['drivers']);
  return { drivers: readMappings(drivers, 'sales.drivers', { ...copySources, order: 'field' }) as Record<string, SalesDriverMapping> };
}

function readTimeZone(value: unknown, now: Date): string {
  if (typeof value !== 'string') fail('"timeZone" is missing. Use a name like "Europe/Warsaw".');

  try {
    const year = dayOf(now, value).slice(0, 4);
    const isTooFar = [`${year}-01-01`, `${year}-07-01`].some((day) => noonOf(day, value).toISOString().slice(0, 10) !== day);
    if (isTooFar) fail(`"timeZone" ${value} is too far from UTC. Its days don't fit the days of Grula.`);
  } catch (error) {
    if (error instanceof RangeError) fail(`"timeZone" ${value} doesn't exist. Use a name like "Europe/Warsaw".`);
    throw error;
  }

  return value;
}

export function readConfig(folder: string, now: Date): Config {
  let text: string;

  try {
    text = readFileSync(join(folder, configFile), 'utf8');
  } catch {
    throw invalidInput(`There is no ${configFile} in ${folder}.`);
  }

  let root: Json;

  try {
    root = JSON.parse(text.replace(/^\uFEFF/, '')) as Json;
  } catch (error) {
    fail(`it isn't valid JSON (${(error as Error).message}).`);
  }

  readObject({ root }, 'root', ['grula', 'erp', 'timeZone', 'drivers'], ['customers', 'products', 'sales']);
  const grula = readObject(root, 'grula', ['environmentId'], ['url']);

  return {
    grula: { url: readGrulaUrl(grula.url ?? 'https://api.grula.net'), environmentId: String(grula.environmentId) },
    erp: readErp(root),
    timeZone: readTimeZone(root.timeZone, now),
    customers: root.customers === undefined ? {} : readObject(root, 'customers', [], ['filter']),
    products: root.products === undefined ? {} : readObject(root, 'products', [], ['filter']),
    drivers: readDrivers(root),
    ...(root.sales !== undefined && { sales: readSales(root) }),
  };
}

export function readSecret(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw invalidInput(`The environment variable ${name} is missing.`);
  return value;
}
