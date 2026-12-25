// Isolated pstack delivery exercise. Requires only Node.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { labels } from './labels.mjs'
import { amount } from './amount.mjs'

const max = Number.MAX_SAFE_INTEGER
test('labels ignores non-arrays', () => {
  for (const input of [null, undefined, 17, {}, 'red']) assert.deepEqual(labels(input), [])
})
test('labels filters empty, non-string and repeated entries in insertion order', () => {
  const input = Object.freeze(['  Zinc', 7, '蓝  ', 'zinc', null, ' X ', '', ' ', false, 'x'])
  assert.deepEqual(labels(input), ['zinc', '蓝', 'x'])
})
test('labels accepts sparse input and string keys that shadow object fields', () => {
  assert.deepEqual(labels(['constructor', , '  __proto__', ' CONSTRUCTOR ']), ['constructor', '__proto__'])
})
test('amount ignores empty or malformed input', () => {
  for (const input of [null, '42', {}, 0, [], [undefined, null, 7, {}, true]]) assert.equal(amount(input), 0)
})
test('amount treats an omitted quantity as one', () => {
  assert.equal(amount([{ cents: 9 }, { cents: 3, qty: undefined }]), 12)
})
test('amount preserves zero quantity', () => {
  assert.equal(amount([{ cents: 99, qty: 0 }]), 0)
})
test('amount ignores invalid units and prices', () => {
  const wrong = [null, '2', 1.1, -1, true, NaN, Infinity, max + 1]
  assert.equal(amount(wrong.flatMap(v => [{ cents: v }, { cents: 1, qty: v }])), 0)
})
test('unsafe products are skipped and later valid items still count', () => {
  assert.equal(amount([{ cents: max, qty: 3 }, { cents: 2, qty: 5 }]), 10)
})
test('unsafe sums are skipped without discarding the previous total', () => {
  assert.equal(amount([{ cents: max - 2 }, { cents: 10 }, { cents: 2 }]), max)
})
test('the two modules work together on frozen data', () => {
  const rows = Object.freeze([
    Object.freeze({ name: ' USB ', cents: 15, qty: 2 }),
    Object.freeze({ name: 'usb', cents: 53, qty: 0 }),
    Object.freeze({ name: 'app', cents: 4 })
  ])
  assert.deepEqual({ labels: labels(rows.map(r => r.name)), amount: amount(rows) },
    { labels: ['usb', 'app'], amount: 34 })
})
