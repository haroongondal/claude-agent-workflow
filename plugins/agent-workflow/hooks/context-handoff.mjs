// Opus 4.7+, Sonnet 5.5, Fable and Haiku 5.5 get no token count from the API, so this reads the exact usage from the transcript.
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const THRESHOLD = 0.85
const TAIL_BYTES = 2 * 1024 * 1024
const PAUSE_MS = 50 * 60_000 // Claude Code compacts a chat over 200K after about an hour without a request
const HANDOFF_ROOM = 20_000
const NEARLY_FULL = 0.95 // from here a request could fail, so compaction goes ahead

export function windowFor(model) {
  if (process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT === '1') return 200_000
  const m = /(opus|sonnet|haiku|fable|mythos)-(\d)(?!\d)(?:-(\d)(?!\d))?/.exec(model ?? '')
  if (!m) return 200_000
  const [, family, major, minor = '0'] = m
  const version = Number(major) + Number(minor) / 10
  if (family === 'fable' || family === 'mythos') return 1_000_000
  if (family === 'haiku') return version >= 5.5 ? 1_000_000 : 200_000
  // shortcut: Opus/Sonnet 4.6 reach 1M only via [1m], which the transcript doesn't record, so they count as 200K (warns early, never late).
  return version >= 4.7 ? 1_000_000 : 200_000
}

export function lastUsage(jsonl, sidechain = false) {
  const lines = jsonl.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) continue
    let entry
    try { entry = JSON.parse(lines[i]) } catch { continue }
    const { model, usage: u } = entry.message ?? {}
    if (entry.type !== 'assistant' || Boolean(entry.isSidechain) !== sidechain || !u || model === '<synthetic>') continue
    const tokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
      + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0)
    return { model, tokens, at: entry.timestamp }
  }
  return null
}

export function subagentTranscript(sessionPath, agentId) {
  return join(dirname(sessionPath), basename(sessionPath, '.jsonl'), 'subagents', `agent-${agentId}.jsonl`)
}

function tail(path) {
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const buf = Buffer.alloc(Math.min(size, TAIL_BYTES))
    readSync(fd, buf, 0, buf.length, size - buf.length)
    return buf.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

// Both automatic compactions can come long before THRESHOLD: the one after a pause, and the one at the compaction window (400K by
// default on a 1M model). Returns the hold to keep, or null to let the compaction go ahead.
export function holdBack(held, usage, now = Date.now()) {
  if (!usage || usage.tokens >= NEARLY_FULL * windowFor(usage.model)) return null
  if (!held || now - Date.parse(usage.at) >= PAUSE_MS) return { tokens: usage.tokens, told: false }
  return usage.tokens < held.tokens + HANDOFF_ROOM ? held : null
}

const amount = ({ model, tokens }) => `${Math.round(tokens / 1000)}K of ${windowFor(model) / 1000}K tokens (${Math.round(tokens / windowFor(model) * 100)}%)`
const HAND_OFF = 'Stop starting new work, follow your handoff rule if you have one (for example in ~/.claude/CLAUDE.md), and otherwise write '
  + 'the state and the exact next step to a handoff file and print a prompt the user can paste into a new chat.'

export function warning(usage, subagent = false) {
  if (usage.tokens / windowFor(usage.model) < THRESHOLD) return null
  if (subagent) return `Your context is at ${amount(usage)}, past the ${THRESHOLD * 100}% point, and a subagent cannot hand off to a new chat. `
    + `Stop starting new work, finish or safely stop the step you are on, release every lock you hold, and end with a `
    + `report of what is done, what is not and the exact next step (return PARTIAL if your brief asked for DONE or PARTIAL).`
  return `Context is at ${amount(usage)}, past the ${THRESHOLD * 100}% handoff point. ${HAND_OFF}`
}

function readHold(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  if (!input.transcript_path) process.exit(0)
  const sub = Boolean(input.agent_id)
  const path = sub ? subagentTranscript(input.transcript_path, input.agent_id) : input.transcript_path
  let usage
  try {
    usage = lastUsage(tail(path), sub) ?? lastUsage(readFileSync(path, 'utf8'), sub)
  } catch {
    process.exit(0)
  }
  const chatDir = join(dirname(input.transcript_path), basename(input.transcript_path, '.jsonl'))
  const holdPath = join(chatDir, 'context-handoff.json')
  if (input.hook_event_name === 'PreCompact') {
    if (sub || input.trigger !== 'auto') process.exit(0)
    const hold = holdBack(readHold(holdPath), usage)
    if (hold) {
      mkdirSync(chatDir, { recursive: true, mode: 0o700 })
      writeFileSync(holdPath, JSON.stringify(hold))
      console.log(JSON.stringify({ decision: 'block', reason: 'Held back so Claude can hand off to a new chat first. /compact still works.' }))
    } else rmSync(holdPath, { force: true })
    process.exit(0)
  }
  let text = usage && warning(usage, sub)
  const hold = sub ? null : readHold(holdPath)
  if (usage && hold && !hold.told) {
    text ??= `The app was about to compact this chat at ${amount({ ...usage, tokens: hold.tokens })}. That was held back so you can hand off first. ${HAND_OFF}`
    writeFileSync(holdPath, JSON.stringify({ ...hold, told: true }))
  }
  if (text) {
    console.log(JSON.stringify({
      hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: text },
    }))
  }
}
