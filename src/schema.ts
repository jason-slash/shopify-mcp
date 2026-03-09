import { storefrontQuery } from './shopify-client.js';

export interface OperationArg {
  name: string;
  type: string;
  required: boolean;
}

export interface Operation {
  name: string;
  opType: 'query' | 'mutation';
  description: string;
  args: OperationArg[];
}

const INTROSPECTION_QUERY = `{
  __schema {
    queryType {
      fields { name description args { name type { name kind ofType { name kind ofType { name kind ofType { name } } } } } }
    }
    mutationType {
      fields { name description args { name type { name kind ofType { name kind ofType { name kind ofType { name } } } } } }
    }
  }
}`;

interface IntrospectionField {
  name: string;
  description: string | null;
  args: Array<{
    name: string;
    type: TypeRef;
  }>;
}

interface TypeRef {
  name: string | null;
  kind: string;
  ofType?: TypeRef;
}

function resolveTypeName(t: TypeRef): string {
  if (t.kind === 'NON_NULL' && t.ofType) {
    return `${resolveTypeName(t.ofType)}!`;
  }
  if (t.kind === 'LIST' && t.ofType) {
    return `[${resolveTypeName(t.ofType)}]`;
  }
  return t.name ?? 'Unknown';
}

function parseField(
  field: IntrospectionField,
  opType: 'query' | 'mutation'
): Operation {
  return {
    name: field.name,
    opType,
    description: field.description ?? '',
    args: field.args.map((a) => ({
      name: a.name,
      type: resolveTypeName(a.type),
      required: a.type.kind === 'NON_NULL',
    })),
  };
}

export async function introspectSchema(
  domain: string,
  accessToken: string
): Promise<Operation[]> {
  const result = (await storefrontQuery(
    domain,
    accessToken,
    INTROSPECTION_QUERY
  )) as {
    data?: {
      __schema?: {
        queryType?: { fields?: IntrospectionField[] };
        mutationType?: { fields?: IntrospectionField[] };
      };
    };
  };

  const schema = result.data?.__schema;
  const ops: Operation[] = [];

  for (const f of schema?.queryType?.fields ?? []) {
    if (!f.name.startsWith('__')) {
      ops.push(parseField(f, 'query'));
    }
  }
  for (const f of schema?.mutationType?.fields ?? []) {
    ops.push(parseField(f, 'mutation'));
  }

  return ops;
}

export function searchOperations(
  ops: Operation[],
  query: string,
  type?: 'query' | 'mutation'
): Operation[] {
  const q = query.toLowerCase();
  return ops.filter((op) => {
    if (type && op.opType !== type) return false;
    if (!q) return true;
    return (
      op.name.toLowerCase().includes(q) ||
      op.description.toLowerCase().includes(q)
    );
  });
}

export function formatOperation(op: Operation): string {
  const argLines =
    op.args.length > 0
      ? op.args.map(
          (a) => `  $${a.name}: ${a.type}${a.required ? ' (required)' : ''}`
        )
      : ['  (no arguments)'];

  return [
    `${op.opType} ${op.name}`,
    op.description ? `  ${op.description.substring(0, 200)}` : '',
    '',
    'Arguments:',
    ...argLines,
  ]
    .filter(Boolean)
    .join('\n');
}

export async function introspectType(
  domain: string,
  accessToken: string,
  typeName: string
): Promise<string> {
  const result = (await storefrontQuery(
    domain,
    accessToken,
    `{
    __type(name: "${typeName}") {
      name
      kind
      description
      inputFields { name type { name kind ofType { name kind ofType { name kind } } } }
      fields { name type { name kind ofType { name kind } } }
      enumValues { name description }
    }
  }`
  )) as {
    data?: {
      __type?: {
        name: string;
        kind: string;
        description: string | null;
        inputFields?: Array<{
          name: string;
          type: {
            name: string | null;
            kind: string;
            ofType?: {
              name: string | null;
              kind: string;
              ofType?: { name: string | null; kind: string };
            };
          };
        }>;
        fields?: Array<{
          name: string;
          type: {
            name: string | null;
            kind: string;
            ofType?: { name: string | null; kind: string };
          };
        }>;
        enumValues?: Array<{ name: string; description: string | null }>;
      };
    };
  };

  const t = result.data?.__type;
  if (!t) return `Type "${typeName}" not found.`;

  const lines = [`${t.kind} ${t.name}`];
  if (t.description) lines.push(t.description);

  if (t.inputFields) {
    lines.push('', 'Input fields:');
    for (const f of t.inputFields) {
      lines.push(`  ${f.name}: ${resolveTypeName(f.type)}`);
    }
  }
  if (t.fields) {
    lines.push('', 'Fields:');
    for (const f of t.fields) {
      lines.push(`  ${f.name}: ${resolveTypeName(f.type)}`);
    }
  }
  if (t.enumValues) {
    lines.push('', 'Values:');
    for (const v of t.enumValues) {
      lines.push(`  ${v.name}${v.description ? ` — ${v.description}` : ''}`);
    }
  }

  return lines.join('\n');
}
