import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";

/** Redacted summary of a tool call's arguments stored in an audit record. */
export interface AuditedArguments {
  /** Sorted names of supplied top-level arguments declared by `inputSchema`. */
  fields: string[];
  /** Values of supplied `logArguments`, populated only after input validation succeeds. */
  values: Record<string, unknown>;
  /** Count of supplied top-level arguments not declared by `inputSchema`. */
  undeclared: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Extracts top-level property names from a schema's Draft 2020-12 JSON Schema input. */
export function declaredFields(schema: StandardSchemaWithJSON): string[] {
  const json = schema["~standard"].jsonSchema.input({
    target: "draft-2020-12",
  });
  return isObject(json.properties) ? Object.keys(json.properties) : [];
}

/**
 * Builds the audited view of client-supplied arguments. Undeclared keys may
 * hold arbitrary client text, so they are only counted. Pass `values` from
 * `pickValues` on validated input only.
 */
export function auditArguments(
  supplied: unknown,
  declared: readonly string[],
  values: Record<string, unknown> = {},
): AuditedArguments {
  const names = isObject(supplied) ? Object.keys(supplied) : [];
  const fields = names.filter((name) => declared.includes(name)).sort();
  return { fields, values, undeclared: names.length - fields.length };
}

/**
 * Extracts allowlisted `logArguments` values from validated tool input. Never
 * pass unvalidated input: a rejected field can hold arbitrary client text.
 */
export function pickValues(
  validated: unknown,
  loggable: readonly string[],
): Record<string, unknown> {
  if (!isObject(validated)) return {};
  return Object.fromEntries(
    loggable
      .filter((name) => Object.hasOwn(validated, name))
      .map((name) => [name, validated[name]]),
  );
}
