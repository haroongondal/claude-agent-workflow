import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { holdBack, lastUsage, subagentTranscript, warning, windowFor } from './context-handoff.mjs'

test('windowFor maps model ids to their context window', () => {
  for (const id of ['claude-opus-5-5', 'claude-opus-4-7', 'claude-sonnet-5', 'claude-sonnet-5-5',
    'claude-haiku-5-5', 'claude-fable-5-1', 'claude-mythos-5']) assert.equal(windowFor(id), 1_000_000, id)
  for (const id of ['claude-opus-4-6', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001',
    'claude-opus-4-20250514', 'claude-3-5-sonnet-20241022', 'claude-3-sonnet-20240229', 'gateway-alias', undefined])
    assert.equal(windowFor(id), 200_000, String(id))
})

test('lastUsage sums the last main-chat assistant usage and skips the rest', () => {
  const line = (o) => JSON.stringify(o)
  const usage = { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: 849_000, output_tokens: 300 }
  const jsonl = [
    line({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 5 } } }),
    line({ type: 'assistant', timestamp: '2026-12-29T16:39:16.367Z', message: { model: 'claude-opus-5-5', usage } }),
    line({ type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-5-5', usage: { input_tokens: 9 } } }),
    line({ type: 'assistant', message: { model: '<synthetic>', usage: { input_tokens: 0 } } }),
    line({ type: 'user', message: { content: 'has "usage" in text' } }),
    '{"type":"assistant","message":{"usage"', // a line cut off by the tail read
  ].join('\n')
  assert.deepEqual(lastUsage(jsonl), { model: 'claude-opus-5-5', tokens: 850_302, at: '2026-12-29T16:39:16.367Z' })
  assert.equal(lastUsage('{"type":"user"}'), null)
})

test('lastUsage reads only subagent entries when asked, and subagentTranscript finds the file', () => {
  const line = (o) => JSON.stringify(o)
  const jsonl = [
    line({ type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-5-5', usage: { input_tokens: 4, cache_read_input_tokens: 700 } } }),
    line({ type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-5-5', usage: { input_tokens: 5, cache_read_input_tokens: 900, output_tokens: 1 } } }),
    line({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 99 } } }),
  ].join('\n')
  assert.deepEqual(lastUsage(jsonl, true), { model: 'claude-haiku-5-5', tokens: 906, at: undefined })
  assert.deepEqual(lastUsage(jsonl), { model: 'claude-opus-5-5', tokens: 99, at: undefined })
  assert.equal(subagentTranscript('/p/proj/abc-123.jsonl', 'a1b2'), '/p/proj/abc-123/subagents/agent-a1b2.jsonl')
})

test('a subagent warning says it cannot hand off and asks for a report', () => {
  assert.equal(warning({ model: 'claude-haiku-5-5', tokens: 849_999 }, true), null)
  const text = warning({ model: 'claude-haiku-5-5', tokens: 900_000 }, true)
  assert.match(text, /900K of 1000K tokens \(90%\)/)
  assert.match(text, /cannot hand off/)
  assert.match(text, /release every lock/)
  assert.doesNotMatch(text, /CLAUDE\.md/)
})

test('warning fires at 85% of the window only', () => {
  assert.equal(warning({ model: 'claude-opus-5-5', tokens: 849_999 }), null)
  assert.match(warning({ model: 'claude-opus-5-5', tokens: 850_000 }), /850K of 1000K tokens \(85%\)/)
  assert.match(warning({ model: 'claude-sonnet-4-5', tokens: 180_000 }), /180K of 200K tokens \(90%\)/)
})

const NOW = Date.parse('2026-12-29T17:43:00Z')
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString()
const opus = (tokens, minutesAgo = 0) => ({ model: 'claude-opus-5-6', tokens, at: at(minutesAgo) })

test('a compaction after a pause is held back, every time, and says so once', () => {
  assert.deepEqual(holdBack(null, opus(631_000, 64), NOW), { tokens: 631_000, told: false })
  assert.deepEqual(holdBack({ tokens: 631_000, told: true }, opus(700_000, 61), NOW), { tokens: 700_000, told: false })
})

test('a compaction in the middle of work is held back until the handoff has had its room', () => {
  const held = { tokens: 367_000, told: true }
  assert.deepEqual(holdBack(null, opus(367_000), NOW), { tokens: 367_000, told: false })
  assert.equal(holdBack(held, opus(386_999), NOW), held)
  assert.equal(holdBack(held, opus(387_000), NOW), null)
})

test('nothing is held back when the context is nearly full or its size is unknown', () => {
  assert.equal(holdBack(null, opus(950_000, 90), NOW), null)
  assert.equal(holdBack(null, { model: 'claude-sonnet-4-5', tokens: 195_000, at: at(90) }, NOW), null)
  assert.equal(holdBack(null, null, NOW), null)
})

test('as a hook: hold back, tell the main chat once, let /compact and subagents through', () => {
  const dir = mkdtempSync(join(tmpdir(), 'context-handoff-test-'))
  const transcript = join(dir, 'chat-1.jsonl')
  const write = (tokens) => writeFileSync(transcript, JSON.stringify({
    type: 'assistant', timestamp: new Date(Date.now() - 64 * 60_000).toISOString(),
    message: { model: 'claude-opus-5-6', usage: { input_tokens: 1, cache_read_input_tokens: tokens - 1 } },
  }) + '\n')
  const run = (event, more = {}) => {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('./context-handoff.mjs', import.meta.url))], {
      input: JSON.stringify({ hook_event_name: event, transcript_path: transcript, ...more }),
      encoding: 'utf8',
    })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout ? JSON.parse(r.stdout) : null
  }
  try {
    write(631_000)
    assert.equal(run('UserPromptSubmit'), null, 'nothing to say below 85% before a compaction was due')
    assert.equal(run('PreCompact', { trigger: 'manual' }), null)
    assert.equal(run('PreCompact', { trigger: 'auto', agent_id: 'a1' }), null)
    assert.equal(run('PreCompact', { trigger: 'auto' }).decision, 'block')
    assert.ok(existsSync(join(dir, 'chat-1', 'context-handoff.json')), "kept in the chat's own folder")
    assert.equal(run('PostToolUse', { agent_id: 'a1' }), null, 'a subagent does not take the message')
    const { hookSpecificOutput: told } = run('PostToolUse')
    assert.equal(told.hookEventName, 'PostToolUse')
    assert.match(told.additionalContext, /about to compact this chat at 631K of 1000K tokens \(63%\)/)
    assert.match(told.additionalContext, /handoff rule/)
    assert.equal(run('PostToolUse'), null, 'said once')
    write(960_000)
    assert.equal(run('PreCompact', { trigger: 'auto' }), null, 'nearly full: compaction goes ahead')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
