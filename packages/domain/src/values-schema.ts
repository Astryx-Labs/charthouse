/**
 * values.schema.json validation, the way Helm does it at install/template/lint: the merged values are
 * validated against the chart's schema, and an error fails the install. Used by draft lint (values.yaml),
 * draft renders (each values layer) and effective values (values.ts).
 *
 * Validator: ajv (already a dependency of domain, web and agent; maintained, runs in Bun). Dialects follow
 * the schema's `$schema`, as Helm's validator does:
 *
 *   draft-07 (and no $schema)   Ajv (default draft)
 *   draft-06                    Ajv with the draft-06 meta-schema
 *   2019-09                     Ajv2019
 *   2020-12                     Ajv2020
 *   draft-04 / anything else    validated as draft-07 with a warning (ajv 8 dropped draft-04; the
 *                               keywords charts use are the same apart from boolean exclusiveMinimum/Maximum)
 *
 * `format` isn't asserted (no ajv-formats): unknown formats would otherwise make compile fail.
 */
import type { Values } from "@charthouse/core/values";
import Ajv, { type ErrorObject, type ValidateFunction } from "ajv";
import Ajv2019 from "ajv/dist/2019";
import Ajv2020 from "ajv/dist/2020";
import draft06 from "ajv/dist/refs/json-schema-draft-06.json" with { type: "json" };

export type SchemaError = { pointer: string; message: string };
export type CompiledSchema = { validate: (values: Values) => SchemaError[]; dialect: string; warning: string | null } | { error: string };

const options = { allErrors: true, strict: false, validateFormats: false, logger: false } as const;

function dialectOf(schema: { $schema?: unknown }): "draft-07" | "draft-06" | "2019-09" | "2020-12" | "other" {
  const s = typeof schema.$schema === "string" ? schema.$schema : "";
  if (!s || s.includes("draft-07")) return "draft-07";
  if (s.includes("draft-06")) return "draft-06";
  if (s.includes("2019-09")) return "2019-09";
  if (s.includes("2020-12")) return "2020-12";
  return "other";
}

const describe = (e: ErrorObject): string => {
  if (e.keyword === "required") return `missing required property "${(e.params as { missingProperty?: string }).missingProperty}"`;
  if (e.keyword === "additionalProperties") return `property "${(e.params as { additionalProperty?: string }).additionalProperty}" is not allowed`;
  if (e.keyword === "enum") return `${e.message}: ${JSON.stringify((e.params as { allowedValues?: unknown[] }).allowedValues)}`;
  return e.message ?? "invalid";
};

/** Compile a values.schema.json source. Never throws: a schema that can't be used is `{ error }`. */
export function compileValuesSchema(source: string): CompiledSchema {
  let schema: unknown;
  try {
    schema = JSON.parse(source);
  } catch (err) {
    return { error: `Not valid JSON: ${(err as Error).message}` };
  }
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    if (typeof schema !== "boolean") return { error: "A JSON Schema is an object (or a boolean)" };
  }
  const dialect = dialectOf((schema ?? {}) as { $schema?: unknown });
  let validate: ValidateFunction;
  let warning: string | null = null;
  try {
    if (dialect === "2020-12") validate = new Ajv2020(options).compile(schema as object);
    else if (dialect === "2019-09") validate = new Ajv2019(options).compile(schema as object);
    else if (dialect === "draft-06") {
      const ajv = new Ajv(options);
      ajv.addMetaSchema(draft06);
      validate = ajv.compile(schema as object);
    } else if (dialect === "other") {
      const { $schema, ...rest } = schema as { $schema?: unknown };
      warning = `${String($schema)} isn't supported here; validated as draft-07`;
      validate = new Ajv(options).compile(rest);
    } else validate = new Ajv(options).compile(schema as object);
  } catch (err) {
    return { error: `The schema can't be used: ${(err as Error).message}` };
  }
  return {
    dialect,
    warning,
    validate: (values) => (validate(values) ? [] : (validate.errors ?? []).map((e) => ({ pointer: e.instancePath, message: describe(e) }))),
  };
}
