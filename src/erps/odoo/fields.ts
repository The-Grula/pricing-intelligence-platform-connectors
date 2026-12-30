export type Json = Record<string, unknown>;

export interface OdooRecord extends Json {
  id: number;
}

const attributePrefix = 'attribute:';
const attributeValues = 'product_template_attribute_value_ids';

function toPaths(field: string): string[][] {
  return field.startsWith(attributePrefix) ? [[attributeValues, 'name'], [attributeValues, 'attribute_id', 'name']] : [field.split('.')];
}

/** What to read for these fields. The prefix leads to the record that has them. */
export function toSpecification(fields: string[], prefix: string[] = []): Json {
  const specification: Json = {};

  for (const path of fields.flatMap(toPaths)) addPath(specification, [...prefix, ...path]);

  return specification;
}

function addPath(specification: Json, path: string[]): void {
  let level = specification;

  path.forEach((name, index) => {
    const entry = (level[name] ?? {}) as { fields?: Json };
    level[name] = entry;
    if (index < path.length - 1) level = entry.fields ??= {};
  });
}

export function mergeSpecifications(...specifications: Json[]): Json {
  const merged: Json = {};

  for (const specification of specifications) {
    for (const [name, entry] of Object.entries(specification) as [string, { fields?: Json }][]) {
      const fields = (merged[name] as { fields?: Json } | undefined)?.fields;
      merged[name] = fields || entry.fields ? { fields: mergeSpecifications(fields ?? {}, entry.fields ?? {}) } : {};
    }
  }

  return merged;
}

function readPath(value: unknown, names: string[]): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((item) => readPath(item, names)))];
  if (value === false || value === null || value === undefined || value === '') return [];
  const [name, ...rest] = names;
  if (name !== undefined) return readPath((value as Json)[name], rest);
  return [typeof value === 'object' ? String((value as OdooRecord).id) : String(value)];
}

export function readField(record: Json, field: string): string[] {
  if (!field.startsWith(attributePrefix)) return readPath(record, field.split('.'));
  const attribute = field.slice(attributePrefix.length);
  const values = record[attributeValues] as { name: string; attribute_id: { name: string } }[];
  return values.filter((value) => value.attribute_id.name === attribute).map(({ name }) => name);
}
