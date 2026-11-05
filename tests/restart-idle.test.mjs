import assert from 'node:assert/strict'
import test from 'node:test'

import { drainNextTurnMessages, freezeNextTurnInbox, hasUserPending, needsResume } from '../lib/restart-idle.js'

function fakeInbox(state) {
  return {
    get nextStep() { return state.nextStep },
    get nextTurn() { return state.nextTurn },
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

test('queued user input suppresses the continuation prompt', () => {
  const userPending = { inbox: { nextTurn: [{ source: { kind: 'user' } }], nextStep: [] } }
  const pluginOnly = { inbox: { nextTurn: [], nextStep: [{ source: { kind: 'plugin:openviking-memory' } }] } }
  const empty = { inbox: { nextTurn: [], nextStep: [] } }

  assert.equal(hasUserPending(userPending), true)
  assert.equal(hasUserPending(pluginOnly), false)
  assert.equal(hasUserPending(empty), false)
})

test('drains only the next-turn queue and leaves next-step alone', () => {
  const state = {
    nextStep: [{ id: 'step-1' }],
    nextTurn: [{ id: 'turn-1' }, { id: 'turn-2' }],
  }
  const inbox = fakeInbox(state)

  // next-step 属于仍在跑的这一轮; 只扣下等待后续轮的 next-turn, 否则会截断本轮。
  assert.deepEqual(drainNextTurnMessages(inbox), [{ id: 'turn-1' }, { id: 'turn-2' }])
  assert.deepEqual(state.nextStep, [{ id: 'step-1' }])
  assert.deepEqual(state.nextTurn, [])
})

test('drainNextTurnMessages is a no-op for an empty turn queue', () => {
  const state = { nextStep: [{ id: 'step-1' }], nextTurn: [] }
  assert.deepEqual(drainNextTurnMessages(fakeInbox(state)), [])
  assert.deepEqual(state.nextStep, [{ id: 'step-1' }])
})

test('freezeNextTurnInbox holds next-turn insertions without writing them', () => {
  const state = { nextStep: [], nextTurn: [] }
  const inbox = fakeInbox(state)
  const held = []
  const restore = freezeNextTurnInbox(inbox, message => held.push(message))
  const message = { id: 'turn-1' }

  assert.deepEqual(inbox.splice('next-turn', Infinity, 0, [message]), [])
  assert.deepEqual(held, [message])
  assert.deepEqual(state.nextTurn, [])
  restore()
})

test('freezeNextTurnInbox passes next-step insertions and deletions through', () => {
  const state = { nextStep: [], nextTurn: [{ id: 'turn-1' }] }
  const inbox = fakeInbox(state)
  const held = []
  const restore = freezeNextTurnInbox(inbox, message => held.push(message))
  const context = { id: 'ctx-1' }

  inbox.splice('next-step', 0, 0, [context])
  assert.deepEqual(state.nextStep, [context])
  assert.deepEqual(inbox.splice('next-turn', 0, 1, []), [{ id: 'turn-1' }])
  assert.deepEqual(state.nextTurn, [])
  assert.deepEqual(held, [])
  restore()

  const later = { id: 'turn-2' }
  inbox.splice('next-turn', Infinity, 0, [later])
  assert.deepEqual(state.nextTurn, [later])
})
