import assert from 'node:assert/strict';

export const url = process.env.BC_URL ?? 'http://127.0.0.1:7048/BC';
export const companyName = process.env.BC_COMPANY ?? 'CRONUS International Ltd.';
const apiUrl = process.env.BC_API_URL ?? `${url}/api/v2.0`;
const administrator = { name: process.env.BC_USER ?? '', password: process.env.BC_PASSWORD ?? '' };
let company = '';

async function send<T>(method: string, address: string, body?: unknown, user = administrator): Promise<T> {
  const response = await fetch(address, {
    method,
    headers: { Authorization: `Basic ${Buffer.from(`${user.name}:${user.password}`).toString('base64')}`, 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${address} answered ${response.status}: ${text.slice(0, 500)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

export const create = <T>(entity: string, values: Record<string, unknown>): Promise<T> => send('POST', `${apiUrl}/companies(${company})/${entity}`, values);

export async function callCodeunit(name: string, parameters: Record<string, unknown> = {}, user = administrator): Promise<string | undefined> {
  const answer = await send<{ value: string } | undefined>('POST', `${url}/ODataV4/${name}?company=${encodeURIComponent(companyName)}`, parameters, user);
  return answer?.value;
}

export async function findCompany(): Promise<void> {
  assert.match(url, /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//, 'These tests change data. BC_URL must be a local Business Central');
  assert.ok(administrator.name && administrator.password, 'BC_USER and BC_PASSWORD are needed. See test/e2e/README.md');
  const { value } = await send<{ value: { id: string; name: string }[] }>('GET', `${apiUrl}/companies`);
  company = value.find(({ name }) => name === companyName)?.id ?? '';
  assert.ok(company, `There is no company ${companyName}`);
}
