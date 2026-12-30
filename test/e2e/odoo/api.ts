import assert from 'node:assert/strict';

export const url = process.env.ODOO_URL ?? 'http://127.0.0.1:8169';
export const apiKey = process.env.ODOO_API_KEY ?? '';

export async function odoo<T>(model: string, method: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${url}/json/2/${model}/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'X-Odoo-Database': 'grula' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.ok(response.ok, `${model}.${method}: ${text.slice(0, 500)}`);
  return JSON.parse(text) as T;
}

export async function create(model: string, vals: Record<string, unknown>): Promise<number> {
  const [id] = await odoo<number[]>(model, 'create', { vals_list: [vals] });
  return id as number;
}

export async function findId(model: string, domain: unknown[]): Promise<number> {
  const [record] = await odoo<{ id: number }[]>(model, 'search_read', { domain, fields: ['id'], limit: 1 });
  assert.ok(record, `There is no ${model} with ${JSON.stringify(domain)}`);
  return record.id;
}

export async function readCompanyCurrency(): Promise<string> {
  const { uid } = await odoo<{ uid: number }>('res.users', 'context_get', {});
  const [user] = await odoo<{ company_id: [number, string] }[]>('res.users', 'read', { ids: [uid], fields: ['company_id'] });
  const [company] = await odoo<{ currency_id: [number, string] }[]>('res.company', 'read', { ids: [user?.company_id[0]], fields: ['currency_id'] });
  return company?.currency_id[1] ?? '';
}
