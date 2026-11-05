import assert from 'node:assert/strict'
import test from 'node:test'

import { freezeTurnAdmission, hasUserPending, needsResume } from '../lib/restart-idle.js'

function fakeInbox(state) {
  return {
    get nextTurn() { return state.nextTurn },
    get nextStep() { return state.nextStep },
    get hasPending() { return state.nextTurn.length > 0 || state.nextStep.length > 0 },
    splice(target, start, deleteCount, inserted) {
      const list = target === 'next-step' ? state.nextStep : state.nextTurn
      return list.splice(start, deleteCount, ...inserted)
    },
  }
}

test('only a session whose turn is still running is resumed', () => {
  assert.equal(needsResume('running'), true)
  assert.equal(needsResume('idle'), false)
  assert.equal(needsResume(undefined), false)
})

test('detects queued user input', () => {
  const userPending = { inbox: { nextTurn: [{ source: { kind: 'user' } }], nextStep: [] } }
  const pluginOnly = { inbox: { nextTurn: [], nextStep: [{ source: { kind: 'plugin:openviking-memory' } }] } }
  const empty = { inbox: { nextTurn: [], nextStep: [] } }

  assert.equal(hasUserPending(userPending), true)
  assert.equal(hasUserPending(pluginOnly), false)
  assert.equal(hasUserPending(empty), false)
})

test('freezeTurnAdmission keeps queued messages visible but blocks new turns', () => {
  const state = { nextTurn: [{ id: 'turn-1' }], nextStep: [] }
  const inbox = fakeInbox(state)
  assert.equal(inbox.hasPending, true)

  const restore = freezeTurnAdmission(inbox)
  assert.equal(inbox.hasPending, false)
  // 消息没有被扣走: 排队区照常显示。
  assert.deepEqual(state.nextTurn, [{ id: 'turn-1' }])
  // 新消息仍能正常写入 inbox(界面可见、事件可持久化), 但不会触发新轮。
  inbox.splice('next-turn', Infinity, 0, [{ id: 'turn-2' }])
  assert.deepEqual(state.nextTurn.map(message => message.id), ['turn-1', 'turn-2'])
  assert.equal(inbox.hasPending, false)

  restore()
  assert.equal(inbox.hasPending, true)
})

test('freezeTurnAdmission restores an own hasPending descriptor', () => {
  const inbox = { hasPending: true }
  const restore = freezeTurnAdmission(inbox)
  assert.equal(inbox.hasPending, false)
  restore()
  assert.equal(inbox.hasPending, true)
})
