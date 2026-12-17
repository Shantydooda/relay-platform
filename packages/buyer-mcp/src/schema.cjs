'use strict';

// A small JSON Schema validator for the tool input schemas in tools.cjs. It covers
// exactly the keywords those schemas use (type, properties, required,
// additionalProperties: false, items, maxItems, pattern, minLength, maxLength,
// minimum, maximum, enum) and refuses any other keyword, so a schema can't
// silently promise a check that isn't made. The buyer operations re-validate
// everything; this gives the model a precise message to correct its call.

const KEYWORDS = new Set(['type', 'description', 'properties', 'required', 'additionalProperties', 'items', 'maxItems', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'enum', 'title', 'default']);
const TYPES = new Set(['object', 'string', 'integer', 'number', 'boolean', 'array']);

function typeOf(value) {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

// Throws if a schema uses a keyword this validator does not implement.
function assertSupported(schema, path = '#') {
  for (const key of Object.keys(schema)) if (!KEYWORDS.has(key)) throw new TypeError(`Unsupported schema keyword ${key} at ${path}`);
  if (schema.type !== undefined && !TYPES.has(schema.type)) throw new TypeError(`Unsupported type ${schema.type} at ${path}`);
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) throw new TypeError(`additionalProperties must be false at ${path}`);
  for (const [name, child] of Object.entries(schema.properties || {})) assertSupported(child, `${path}/properties/${name}`);
  if (schema.items) assertSupported(schema.items, `${path}/items`);
}

// Returns the first problem as a plain sentence, or null when the value is valid.
function validate(schema, value, path = 'arguments') {
  const actual = typeOf(value);
  if (schema.type && !(actual === schema.type || (schema.type === 'number' && actual === 'integer'))) return `${path} must be ${article(schema.type)}.`;
  if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of: ${schema.enum.join(', ')}.`;
  if (actual === 'string') {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) return `${path} must be at least ${schema.minLength} characters.`;
    if (schema.maxLength !== undefined && length > schema.maxLength) return `${path} must be at most ${schema.maxLength} characters.`;
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) return `${path} must match ${schema.pattern}.`;
  }
  if (actual === 'integer' || actual === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be at least ${schema.minimum}.`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be at most ${schema.maximum}.`;
  }
  if (actual === 'array') {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} may hold at most ${schema.maxItems} items.`;
    if (schema.items) {
      for (let index = 0; index < value.length; index++) {
        const problem = validate(schema.items, value[index], `${path}[${index}]`);
        if (problem) return problem;
      }
    }
  }
  if (actual === 'object') {
    for (const name of schema.required || []) if (!Object.hasOwn(value, name)) return `${path}.${name} is required.`;
    const properties = schema.properties || {};
    if (schema.additionalProperties === false) {
      const unknown = Object.keys(value).filter(name => !Object.hasOwn(properties, name));
      if (unknown.length) return `${path} has unsupported fields: ${unknown.slice(0, 5).join(', ')}.`;
    }
    for (const [name, child] of Object.entries(properties)) {
      if (!Object.hasOwn(value, name)) continue;
      const problem = validate(child, value[name], `${path}.${name}`);
      if (problem) return problem;
    }
  }
  return null;
}

function article(type) {
  return { object: 'an object', integer: 'a whole number', array: 'a list', string: 'text', number: 'a number', boolean: 'true or false' }[type] || type;
}

module.exports = { validate, assertSupported };
