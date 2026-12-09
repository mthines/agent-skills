// A JSON Schema (2020-12) subset validator for the .agents/aw/*.schema.json files, so L1 runs with no install.
// SUPPORTED lists every keyword it implements; unsupportedKeywords() names any other keyword a schema uses,
// because a keyword this validator skipped would let an invalid example pass.

export const SUPPORTED = new Set([
  "$schema", "$id", "$defs", "$ref", "$comment", "title", "description", "default", "examples", "deprecated", "markdownDescription",
  "type", "enum", "const", "pattern", "minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
  "items", "minItems", "maxItems", "uniqueItems", "required", "properties", "additionalProperties", "patternProperties",
  "dependentRequired", "propertyNames", "minProperties", "oneOf", "anyOf", "allOf", "not",
]);

const SUBSCHEMA_MAPS = ["properties", "patternProperties", "$defs"];
const SUBSCHEMA_LISTS = ["oneOf", "anyOf", "allOf"];
const SUBSCHEMA_ONE = ["items", "additionalProperties", "propertyNames", "not"];

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const at = (path, key) => (typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key);
const typeMatches = (want, t) => want === t || (want === "number" && t === "integer");

// Calls fn(node, path, kind) for every subschema; kind is the keyword that holds it.
export function eachSubschema(schema, fn, path = "", kind = "root") {
  if (!schema || typeof schema !== "object") return;
  fn(schema, path, kind);
  for (const k of SUBSCHEMA_MAPS) for (const [name, sub] of Object.entries(schema[k] ?? {})) eachSubschema(sub, fn, `${path}/${k}/${name}`, k);
  for (const k of SUBSCHEMA_LISTS) (schema[k] ?? []).forEach((sub, i) => eachSubschema(sub, fn, `${path}/${k}/${i}`, k));
  for (const k of SUBSCHEMA_ONE) if (schema[k] && typeof schema[k] === "object") eachSubschema(schema[k], fn, `${path}/${k}`, k);
}

export function unsupportedKeywords(schema) {
  const out = [];
  eachSubschema(schema, (node, path) => {
    for (const k of Object.keys(node)) if (!SUPPORTED.has(k)) out.push(`${path || "/"}: ${k}`);
  });
  return out;
}

// Every property, pattern property, $def, items schema and additionalProperties schema needs a description,
// directly or through its $ref. oneOf/anyOf/allOf branches are described by their parent.
export function missingDescriptions(schema) {
  const missing = [];
  const described = (node) => node.description || (node.$ref && resolveRef(schema, node.$ref)?.description);
  eachSubschema(schema, (node, path, kind) => {
    if (["properties", "patternProperties", "$defs", "items", "additionalProperties", "root"].includes(kind) && !described(node)) missing.push(path || "/");
  });
  return missing;
}

function resolveRef(root, ref) {
  if (!ref.startsWith("#/$defs/")) throw new Error(`only local #/$defs/ refs are supported, got ${ref}`);
  return root.$defs?.[ref.slice("#/$defs/".length)];
}

export function validate(schema, doc) {
  const errors = [];
  const walk = (s, v, path) => {
    const err = (m) => errors.push(`${path || "(root)"}: ${m}`);
    if (s === true || s === undefined) return;
    if (s === false) return err("is not allowed");
    if (s.$ref) {
      const target = resolveRef(schema, s.$ref);
      if (!target) return err(`unresolved $ref ${s.$ref}`);
      walk(target, v, path);
    }
    if (s.const !== undefined && JSON.stringify(v) !== JSON.stringify(s.const)) return err(`must be ${JSON.stringify(s.const)}, got ${JSON.stringify(v)}`);
    if (s.enum && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) return err(`must be one of ${s.enum.map((e) => JSON.stringify(e)).join(", ")}, got ${JSON.stringify(v)}`);
    const t = typeOf(v);
    if (s.type) {
      const want = Array.isArray(s.type) ? s.type : [s.type];
      if (!want.some((w) => typeMatches(w, t))) return err(`must be ${want.join(" or ")}, got ${t}`);
    }
    if (t === "string") {
      if (s.minLength !== undefined && v.length < s.minLength) err(`must be at least ${s.minLength} character(s)`);
      if (s.maxLength !== undefined && v.length > s.maxLength) err(`must be at most ${s.maxLength} character(s)`);
      if (s.pattern && !new RegExp(s.pattern, "u").test(v)) err(`must match ${s.pattern}, got ${JSON.stringify(v)}`);
    }
    if (t === "integer" || t === "number") {
      if (s.minimum !== undefined && v < s.minimum) err(`must be at least ${s.minimum}, got ${v}`);
      if (s.maximum !== undefined && v > s.maximum) err(`must be at most ${s.maximum}, got ${v}`);
      if (s.exclusiveMinimum !== undefined && v <= s.exclusiveMinimum) err(`must be more than ${s.exclusiveMinimum}, got ${v}`);
      if (s.exclusiveMaximum !== undefined && v >= s.exclusiveMaximum) err(`must be less than ${s.exclusiveMaximum}, got ${v}`);
    }
    if (t === "array") {
      if (s.minItems !== undefined && v.length < s.minItems) err(`needs at least ${s.minItems} item(s)`);
      if (s.maxItems !== undefined && v.length > s.maxItems) err(`allows at most ${s.maxItems} item(s)`);
      if (s.uniqueItems && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) err("must not repeat an item");
      if (s.items !== undefined) v.forEach((item, i) => walk(s.items, item, at(path, i)));
    }
    if (t === "object") {
      const keys = Object.keys(v);
      for (const [key, required] of Object.entries(s.dependentRequired ?? {})) {
        if (!Object.hasOwn(v, key)) continue;
        for (const other of required) if (!Object.hasOwn(v, other)) err(`${key} requires ${other}`);
      }
      if (s.minProperties !== undefined && keys.length < s.minProperties) err(`needs at least ${s.minProperties} key(s)`);
      for (const r of s.required ?? []) if (!Object.hasOwn(v, r)) err(`is missing required key ${r}`);
      for (const k of keys) {
        if (s.propertyNames) walk(s.propertyNames, k, at(path, k));
        let matched = false;
        if (s.properties && Object.hasOwn(s.properties, k)) { matched = true; walk(s.properties[k], v[k], at(path, k)); }
        for (const [re, sub] of Object.entries(s.patternProperties ?? {})) {
          if (new RegExp(re, "u").test(k)) { matched = true; walk(sub, v[k], at(path, k)); }
        }
        if (!matched && s.additionalProperties !== undefined) walk(s.additionalProperties, v[k], at(path, k));
      }
    }
    for (const sub of s.allOf ?? []) walk(sub, v, path);
    const branchErrors = (sub) => { const saved = errors.length; walk(sub, v, path); return errors.splice(saved); };
    if (s.anyOf) {
      const results = s.anyOf.map(branchErrors);
      if (!results.some((r) => r.length === 0)) err(`matches none of anyOf: ${results.map((r) => r[0]).join(" | ")}`);
    }
    if (s.oneOf) {
      const results = s.oneOf.map(branchErrors);
      const passing = results.filter((r) => r.length === 0).length;
      if (passing !== 1) err(passing === 0 ? `matches none of oneOf: ${results.map((r) => r[0]).join(" | ")}` : `matches ${passing} oneOf branches, expected exactly 1`);
    }
    if (s.not && branchErrors(s.not).length === 0) err("matches a schema it must not match");
  };
  walk(schema, doc, "");
  return errors;
}
