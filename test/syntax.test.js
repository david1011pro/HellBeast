import test from 'node:test'
import assert from 'node:assert/strict'
import { plan, rebuild, valid } from '../syntax.js'

const samples = [
  [
    'calc.js',
    'function price(x){return x}',
    'function price(x){const a=0;return x+1}function extra(){}',
  ],
  ['class.ts', 'class A { foo(){return 1} }', 'class A { foo(){return 2} bar(){} }'],
  ['view.tsx', 'export const View=()=> <div a={1} b={2}/>', 'export const View=()=> <div a={3} b={4}/>'],
  ['view.jsx', 'const A = () => <b>Old</b>', 'const A = () => <b>New</b>; const extra = 1'],
  ['code.mts', 'const x={ a:1, b:2 }', 'const x={ a:3, b:4 }'],
  ['utf.cjs', '\uFEFFconst имя=1;\r\nconst k=4;\r\n', '\uFEFFconst имя=2;\r\nconst k=6;\r\n'],
  ['empty.cts', '', 'const a=3;\nconst b=4;\n'],
  ['nested.mjs', 'function a(){ log(0); return 5; }', 'function a(){ return 8; }'],
]
for (const [file, a, b] of samples)
  test('AST round trip ' + file, () => {
    const { edits } = plan(file, a, b)
    assert.ok(edits?.length >= 2, JSON.stringify(edits))
    assert.equal(rebuild(a, edits), b)
    assert.equal(rebuild(a, []), a)
    assert.ok(valid(file, b))
  })
test('unparseable syntax and large sources fall back explicitly', () => {
  assert.equal(plan('oops.ts', '', 'const = ;').fallback, 'parse_error')
  assert.equal(plan('long.ts', '', ' '.repeat(524289)).fallback, 'size_limit')
})
