import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";

/** What an audit record keeps of a call's arguments. */
export interface AuditedArguments {
  /** Names of the supplied arguments that the tool declares. */
  fields: string[];
  /** Values of the tool's `logArguments`, once the input has been validated. */
  values: Record<string, unknown>;
  /** How many supplied arguments the tool does not declare. */
  undeclared: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The argument names a schema declares, from its JSON Schema. */
export function declaredFields(schema: StandardSchemaWithJSON): string[] {
  const json = schema["~standard"].jsonSchema.input({
    target: "draft-2020-12",
  });
  return isObject(json.properties) ? Object.keys(json.properties) : [];
}

/**
 * Argument names come from the client, so an undeclared one can hold any text
 * and is only counted. `values` must come from `pickValues`.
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
 * The loggable values of a validated input. Never pass a rejected one: an "id"
 * that failed validation can hold any text.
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
