/**
 * Smoke test for the shipped package. Run: npm test
 * The deeper host-shape checks live in scripts/verify-host.mjs.
 */
import assert from 'node:assert/strict'
import { buildBoard, buildTaskPayload, classifyResult } from '../lib/model.js'

let checked = 0
const ok = (label, condition) => {
  assert.ok(condition, label)
  checked += 1
}

const payload = buildTaskPayload({
  dispatchId: 'd-demo',
  branch: 'b1',
  total: 2,
  goal: '把 auth 换成 JWT',
  writeScopes: ['src/auth'],
  reportPath: 'C:/w/.dsh-dispatch/d-demo/b1/result.json',
})

ok('task brief names the branch', payload.includes('d-demo/b1'))
ok('task brief carries the result contract', payload.includes('result.json') && payload.includes('target'))
ok('upstream text is fenced as data', payload.includes('DATA-BEGIN-'))
ok('no undefined leaks into the brief', !payload.includes('undefined'))

ok('missing result is a gap', classifyResult(undefined).kind === 'missing')
ok('an empty object is not done', classifyResult({}).kind === 'invalid')
ok('a changed target wins over done', classifyResult({ status: 'done', target: 'changed', summary: 'x' }).kind === 'changed')
ok('blocked is not done', classifyResult({ status: 'blocked' }).kind === 'blocked')

const board = buildBoard([
  { branch: 'b1', status: 'running', turn: 1, step: 3, lastTool: 'write', files: 2, idleFor: 4000 },
  { branch: 'b2', status: 'needs-approval', turn: 2, step: 1, lastTool: 'bash', files: 0, idleFor: 31000 },
])
ok('board renders one row per branch', board.split('\n').length === 4)
ok('board shows the branch state', board.includes('needs-approval'))

console.log(`smoke: ${checked} checks passed`)