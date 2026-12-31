/**
 * Lead guard pure-logic tests. Run: node scripts/verify-lead-guard.mjs
 */
import assert from 'node:assert/strict'
import { leadGuardDenial, LEAD_GUARD_HEAVY_TOOLS } from '../lib/lead-guard.js'

let checked = 0
const ok = (label, condition) => { assert.ok(condition, label); checked += 1 }

const owner = { id: 'sess-lead', session: { id: 'sess-lead' } }
const branchAgent = { id: 'sess-branch', session: { id: 'sess-branch' } }
const state = {
  modes: { 'sess-lead': true },
  dispatches: {
    'd-active': {
      ownerSessionId: 'sess-lead',
      branches: [
        { branch: 'b1', sessionId: 'sess-branch', state: 'running' },
        { branch: 'b2', sessionId: 'sess-branch2', state: 'settled' },
      ],
    },
    'd-queued': {
      ownerSessionId: 'sess-lead',
      branches: [{ branch: 'b1', sessionId: 'sess-branch3', state: 'queued' }],
    },
    'd-other': {
      ownerSessionId: 'sess-other',
      branches: [{ branch: 'b1', sessionId: 'sess-other-branch', state: 'running' }],
    },
  },
}
const exec = (name, agent = owner) => ({ name, agent })

ok('config off disables the guard', leadGuardDenial(exec('ops_bash'), state, { leadGuard: 'off' }) === undefined)
ok('config block enables the guard', typeof leadGuardDenial(exec('ops_bash'), state, { leadGuard: 'block' }) === 'string')
ok('denial explains lightweight coordination, active branches, delegation and /dispatch off',
  (() => {
    const reason = leadGuardDenial(exec('ops_bash'), state, { leadGuard: 'block' })
    return reason.includes('轻量协调') && reason.includes('d-active/b1') && reason.includes('dispatch_spawn')
      && reason.includes('subagent') && reason.includes('/dispatch off')
  })())
ok('every heavy tool is denied for an active dispatcher', [...LEAD_GUARD_HEAVY_TOOLS].every(name => typeof leadGuardDenial(exec(name), state, { leadGuard: 'block' }) === 'string'))
ok('dispatch_* tools stay allowed', ['dispatch_status', 'dispatch_wait', 'dispatch_collect', 'dispatch_send', 'dispatch_spawn', 'dispatch_cancel', 'dispatch_archive']
  .every(name => leadGuardDenial(exec(name), state, { leadGuard: 'block' }) === undefined))
ok('subagent delegation stays allowed', ['subagent', 'subagent_fork', 'send_message'].every(name => leadGuardDenial(exec(name), state, { leadGuard: 'block' }) === undefined))
ok('integration edits stay allowed', ['apply_patch', 'edit', 'write', 'present'].every(name => leadGuardDenial(exec(name), state, { leadGuard: 'block' }) === undefined))
ok('dispatch mode off disables the guard', leadGuardDenial(exec('ops_bash'), { ...state, modes: { 'sess-lead': false } }, { leadGuard: 'block' }) === undefined)
ok('a different session (not the dispatcher) is not blocked', leadGuardDenial(exec('ops_bash', branchAgent), state, { leadGuard: 'block' }) === undefined
  && leadGuardDenial(exec('ops_bash', { id: 'sess-other' }), state, { leadGuard: 'block' }) === undefined)
ok('the dispatcher is not blocked once all its branches settled', (() => {
  const settled = { modes: { 'sess-lead': true }, dispatches: { 'd-active': { ownerSessionId: 'sess-lead', branches: [{ branch: 'b1', state: 'settled' }, { branch: 'b2', state: 'settled' }] } } }
  return leadGuardDenial(exec('ops_bash'), settled, { leadGuard: 'block' }) === undefined
})())
ok('a queued branch alone keeps the guard active', typeof leadGuardDenial(exec('ops_inspect_local_file'), { modes: { 'sess-lead': true }, dispatches: { 'd-q': state.dispatches['d-queued'] } }, { leadGuard: 'block' }) === 'string')
ok('malformed input never throws and never blocks', leadGuardDenial(undefined, undefined, { leadGuard: 'block' }) === undefined
  && leadGuardDenial(exec('ops_bash'), null, { leadGuard: 'block' }) === undefined
  && leadGuardDenial(exec('ops_bash'), { modes: null, dispatches: 'bad' }, { leadGuard: 'block' }) === undefined)

console.log(`verify-lead-guard: ${checked} checks passed`)
