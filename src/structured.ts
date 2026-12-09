/**
 * Structured output for external Pi children.
 *
 * DSH's in-process children capture structured results through a child-scoped
 * `structured_output` tool. A Pi child runs its own loop with its own tools, so
 * the provider instead asks for one JSON value in the final reply and enforces
 * the same enforced JSON-schema subset (`dsh-tools/json-schema`) locally before
 * reporting `SubagentResult.structured`.
 */

/** Instruction appended to the delegated prompt when a schema is requested. */
export function structuredInstruction(schema: unknown): string {
  return 'Report your final answer as ONE JSON value and nothing else — no prose, no code fences, '
    + 'no comments. The value must satisfy this JSON schema exactly:\n'
    + JSON.stringify(schema)
}

/** Outcome of reading one final reply as a structured result. */
export type ParsedStructured =
  | { ok: true; value: unknown }
  | { ok: false; violations: string[] }

/**
 * Extract and validate a structured value from the child's final text.
 *
 * Accepts a bare JSON value or a single fenced block; falls back to the
 * outermost `{…}`/`[…]` slice when the model wrapped the value in text.
 */
export function parseStructured(text: string, schema: unknown): ParsedStructured {
  const body = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(body)
  const candidates: unknown[] = []
  const push = (raw: string): void => {
    try { candidates.push(JSON.parse(raw)) } catch { /* not JSON; try the next candidate */ }
  }
  push(body)
  if (fenced !== null) push(fenced[1] ?? '')
  const start = body.search(/[{[\]}]/)
  const end = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'))
  if (start >= 0 && end > start) push(body.slice(start, end + 1))
  if (candidates.length === 0) {
    return { ok: false, violations: ['reply contains no JSON value'] }
  }
  let lastViolations: string[] = []
  for (const candidate of candidates) {
    const violations: string[] = []
    checkValue(schema, candidate, 'value', violations)
    if (violations.length === 0) return { ok: true, value: candidate }
    lastViolations = violations
  }
  return { ok: false, violations: lastViolations }
}

type JsonType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null'

function jsonType(value: unknown): JsonType {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  switch (typeof value) {
    case 'object': return 'object'
    case 'string': return 'string'
    case 'number': return 'number'
    case 'boolean': return 'boolean'
    default: return 'object'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function scalarEquals(left: unknown, right: unknown): boolean {
  return left === right
}

/**
 * Validate one value against the enforced schema subset.
 *
 * Mirrors `validateJsonSchemaValue` in `dsh-tools` (`json-schema.ts`): object
 * `properties`/`required`/`additionalProperties`, array `items`, scalar
 * `enum`/`const`, and exactly-one `oneOf`.
 */
function checkValue(schema: unknown, value: unknown, path: string, out: string[]): void {
  if (!isRecord(schema)) return
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((branch) => {
      const violations: string[] = []
      checkValue(branch, value, path, violations)
      return violations.length === 0
    })
    if (matches.length !== 1) {
      out.push(`${path}: expected exactly one oneOf branch to match, matched ${matches.length}`)
    }
    return
  }
  const type = schema.type as JsonType | undefined
  if (type !== undefined) {
    const actual = jsonType(value)
    const ok = type === 'object' ? actual === 'object'
      : type === 'array' ? actual === 'array'
        : type === 'integer' ? typeof value === 'number' && Number.isInteger(value)
          : type === 'number' ? typeof value === 'number' && Number.isFinite(value)
            : type === 'null' ? value === null
              : actual === type
    if (!ok) {
      out.push(`${path}: expected ${type}, got ${actual}`)
      return
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((allowed) => scalarEquals(allowed, value))) {
    out.push(`${path}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`)
  }
  if (Object.hasOwn(schema, 'const') && !scalarEquals(schema.const, value)) {
    out.push(`${path}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`)
  }
  if (type === 'object' && isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {}
    for (const name of Array.isArray(schema.required) ? schema.required : []) {
      if (typeof name === 'string' && !Object.hasOwn(value, name)) {
        out.push(`${path}: missing required property "${name}"`)
      }
    }
    for (const [name, item] of Object.entries(value)) {
      const child = properties[name]
      if (child === undefined) {
        if (schema.additionalProperties === false) {
          out.push(`${path}: unexpected property "${name}"`)
        }
        continue
      }
      checkValue(child, item, `${path}.${name}`, out)
    }
  }
  if (type === 'array' && Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => { checkValue(schema.items, item, `${path}[${index}]`, out) })
  }
}
