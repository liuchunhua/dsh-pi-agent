import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseStructured, structuredInstruction } from '../src/structured.ts'

const schema = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    count: { type: 'integer' },
    tags: { type: 'array', items: { type: 'string' } },
    kind: { enum: ['a', 'b'] },
  },
  required: ['name', 'kind'],
  additionalProperties: false,
}
const valid = { name: 'pi', count: 2, tags: ['x'], kind: 'a' }

test('accepts a bare JSON value', () => {
  assert.deepEqual(parseStructured(JSON.stringify(valid), schema), { ok: true, value: valid })
})

test('accepts a fenced block', () => {
  const reply = `Here it is:\n\`\`\`json\n${JSON.stringify(valid)}\n\`\`\`\n`
  assert.deepEqual(parseStructured(reply, schema), { ok: true, value: valid })
})

test('falls back to the outermost braces when the value is wrapped in prose', () => {
  assert.deepEqual(parseStructured(`Sure! ${JSON.stringify(valid)} — done.`, schema), { ok: true, value: valid })
})

test('rejects a reply without a JSON value', () => {
  assert.deepEqual(parseStructured('I could not produce the file.', schema), {
    ok: false,
    violations: ['reply contains no JSON value'],
  })
})

test('reports every violated keyword of the enforced subset', () => {
  const parsed = parseStructured('{"name":7,"count":1.5,"tags":[1,"ok",true],"extra":true}', schema)
  assert.equal(parsed.ok, false)
  if (parsed.ok) return
  assert.deepEqual(parsed.violations, [
    'value: missing required property "kind"',
    'value.name: expected string, got number',
    'value.count: expected integer, got number',
    'value.tags[0]: expected string, got number',
    'value.tags[2]: expected string, got boolean',
    'value: unexpected property "extra"',
  ])
})

test('a number is accepted where the schema says number, an integer only where it says integer', () => {
  assert.equal(parseStructured('1.5', { type: 'number' }).ok, true)
  assert.equal(parseStructured('1.5', { type: 'integer' }).ok, false)
  assert.equal(parseStructured('2', { type: 'integer' }).ok, true)
})

test('matches const, enum, and null strictly', () => {
  assert.equal(parseStructured('"a"', { const: 'a' }).ok, true)
  assert.equal(parseStructured('"b"', { const: 'a' }).ok, false)
  assert.equal(parseStructured('null', { type: 'null' }).ok, true)
  assert.equal(parseStructured('null', { type: 'string' }).ok, false)
})

test('oneOf requires exactly one branch to match', () => {
  const stringOrNumber = { oneOf: [{ type: 'string' }, { type: 'number' }] }
  assert.equal(parseStructured('"x"', stringOrNumber).ok, true)
  const none = parseStructured('true', stringOrNumber)
  if (none.ok) assert.fail('true matches neither branch')
  assert.deepEqual(none.violations, ['value: expected exactly one oneOf branch to match, matched 0'])
  const both = parseStructured('1', { oneOf: [{ type: 'number' }, { type: 'integer' }] })
  if (both.ok) assert.fail('1 matches both branches')
  assert.deepEqual(both.violations, ['value: expected exactly one oneOf branch to match, matched 2'])
})

test('the instruction asks for one JSON value and embeds the schema', () => {
  const text = structuredInstruction({ type: 'object' })
  assert.match(text, /ONE JSON value/)
  assert.ok(text.endsWith(JSON.stringify({ type: 'object' })))
})
