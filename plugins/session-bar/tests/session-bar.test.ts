import { describe, expect, mock, test } from 'claude-code/testing'
import type { On, RenderPropsOf } from 'claude-code'

import { EMPTY, isDue, pastDrops, short } from '../hooks/context'
import { elapsed, modelLabel, NO_TASK, sparkline, withTurn } from '../hooks/task'

const PLUGIN = 'session-bar'
const LIMIT = 967_000
const START = { cwd: '/', surface: 'desktop', isInteractive: true } as const
const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const

const BAND: RenderPropsOf['AbovePrompt'] = {
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 10,
  bodyColumns: 160,
  scroll: { offset: 0, bodyRows: 10 },
  view: {},
}

const PONYTAIL = {
  level: 'full',
  model: 'claude-opus-5-6',
  cost: 11.59,
  turns: 4,
  turnCosts: [8.4, 0.05, 2.57, 0.57],
  tokens: { input: 30_000, output: 116_000, cacheRead: 13_870_000, cacheWrite: 700_000 },
  busyMs: 1_516_000,
  reused: [],
  created: [],
  openCallers: [],
  tests: { state: 'none' },
}

const boundary = (preTokens: number, postTokens: number) =>
  JSON.stringify({ subtype: 'compact_boundary', compactMetadata: { preTokens, postTokens } })

type Engine = { tokens?: number; usd?: number; grep?: string; drop?: string; turns?: number; ponytail?: object; agents?: string[]; isBusy?: boolean }

function standInForEngine(on: On, engine: Engine) {
  const seen = { prompts: [] as { text: string; wait?: boolean }[], toasts: [] as string[], commands: [] as unknown[], copied: '', asked: 0 }
  const context = () => ({
    window: 1_000_000,
    tokens: engine.tokens,
    breakdown: {
      autoCompactThreshold: LIMIT,
      rawMaxTokens: 1_000_000,
      totalTokens: engine.tokens ?? 0,
      categories: [{ id: 'messages', tokens: (engine.tokens ?? 0) - 100_000 }],
    },
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', () => ({ sessionId: 's' }))
  on('session.info', () => ({ value: { transcriptPath: '/t/s.jsonl' } }))
  on('session.turns', () => ({ value: engine.turns ?? 0 }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [], cost: { usd: engine.usd ?? 0 }, context: context() } as never }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('state.get', { plugin: 'ponytail' } as never, () => ({ value: { value: engine.ponytail, version: 1 } }) as never)
  on('state.get', { plugin: 'agents-panel' } as never, () => {
    const value = engine.agents && { agents: engine.agents.map(status => ({ status })) }
    return { value: { value, version: 1 } } as never
  })
  on('state.set', { plugin: 'session-bar', key: 'agentsAsked' }, (_, e, next) => {
    seen.asked += 1
    return next(e)
  })
  on('process.run', () => ({
    value: { exitCode: 0, stdout: engine.grep ?? '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('tool.call', () => ({ result: {} }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('command.run', (_, e) => {
    seen.commands.push([e.command, e.args])
    return engine.isBusy ? new Promise<never>(() => {}) : { text: '' }
  })
  on('ui.copy', (_, e) => {
    seen.copied = e.text
    return { value: { isCopied: true } } as never
  })
  on('ui.toast', (_, e) => {
    seen.toasts.push(String(e.text))
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => {
    seen.prompts.push({ text: e.text, wait: e.wait })
    return engine.drop === undefined ? { text: e.text } : { drop: engine.drop }
  })

  return seen
}

const bar = (surface: (typeof SURFACES)[number], props = {}) =>
  ({ plugin: PLUGIN, surface, component: 'AbovePrompt', props: { ...BAND, ...props } }) as const

describe('counting', () => {
  test('past compactions are summed from the transcript', async () => {
    const lines = [boundary(380_698, 104_148), 'not json', boundary(395_613, 96_227), '{"subtype":"other"}', ''].join('\n')
    expect(pastDrops(lines, 122_000)).toEqual({ dropped: 154_550 + 177_386, compactions: 2 })
    expect(pastDrops('', 122_000)).toEqual({ dropped: 0, compactions: 0 })
  })

  test('the alert starts at 85% and comes back only after as much again', async () => {
    const at = (total: number, handoffAt = 0) => isDue({ ...EMPTY, live: total, handoffAt, limit: 100 })
    expect([at(84), at(85), at(85, 85), at(169, 85), at(170, 85)]).toEqual([false, true, false, false, true])
    expect(isDue({ ...EMPTY, live: 1e9 })).toBe(false)
  })
})

test('a turn adds its own cost, also when the ledger starts over', async () => {
  const one = withTurn(NO_TASK, { cost: 2, turns: 1, durationMs: 1000, model: 'claude-opus-5-6' })
  const two = withTurn(one, { cost: 2.5, turns: 2, durationMs: 500 })
  expect(two).toEqual({ ...NO_TASK, model: 'claude-opus-5-6', cost: 2.5, billed: 2.5, turns: 2, busyMs: 1500, turnCosts: [2, 0.5] })
  expect(withTurn(two, { cost: 0.1, turns: 3, durationMs: 0 }).turnCosts).toEqual([2, 0.5, 0.1])
})

test('labels', async () => {
  expect([0, 12, 1500, 246_000, 14_716_000].map(short)).toEqual(['0', '12', '2K', '246K', '14.72M'])
  expect(['claude-opus-5-6', 'claude-fable-5-20260101', 'gpt'].map(modelLabel)).toEqual(['Opus 5.6', 'Fable 5', 'gpt'])
  expect([42_000, 1_516_000, 7_500_000].map(elapsed)).toEqual(['42s', '25m 16s', '2h 5m'])
  expect([sparkline([8, 4, 0]), sparkline([1]), sparkline([0, 0])]).toEqual(['█▅▁', '', ''])
})

for (const surface of SURFACES) {
  test(`${surface}: two rows hold everything the five rows did`, async ($, on) => {
    mock.clock(on, { now: 0 })
    standInForEngine(on, { tokens: 246_000, usd: 11.59, grep: boundary(375_000, 34_000), ponytail: PONYTAIL })
    await $.session.start(START)
    const ui = await $.ui.mount(bar(surface))
    const text = (await ui.findAll({ type: 'Text' })).map(node => node.text)
    for (const fact of [
      'Opus 5.6',
      '246K of 967K in use (25%)',
      '487K total, 241K dropped by 1 compaction',
      '14.72M tokens · 95% cached · 116K out',
      '4 turns · 25m 16s · avg 6m 19s',
    ]) {
      expect(text).toContain(fact)
    }
    expect(text.some(line => line.startsWith('$11.59 · last $0.57 · avg $2.90'))).toBe(true)
    expect(await ui.find({ key: 'menu' })).toBeDefined()
    expect(await ui.find({ key: 'handoff' })).toBeUndefined()
    expect(await ui.find({ key: 'level-lite' })).toBeUndefined()
    await ui.unmount()
  })
}

test('the menu switches the level, runs a review and copies the figures', async ($, on) => {
  mock.clock(on, { now: 0 })
  const seen = standInForEngine(on, { tokens: 246_000, ponytail: PONYTAIL })
  await $.session.start(START)
  const ui = await $.ui.mount(bar('desktop'))
  await ui.press({ key: 'menu' })
  await ui.press({ key: 'copy' })
  expect(seen.copied).toMatch(/^Opus 5\.6\n246K of 967K in use/)
  await ui.press({ key: 'review' })
  await ui.press({ key: 'menu' })
  await ui.press({ key: 'level-lite' })
  expect(seen.commands).toEqual([['ponytail:ponytail-review', ''], ['ponytail:ponytail', 'lite']])
  expect(await ui.find({ key: 'level-lite' })).toBeUndefined()
  expect((await ui.find({ key: 'menu' }))?.text).toMatch(/lite/)
  await ui.unmount()
})

test('without ponytail it counts turns itself and has no menu', async ($, on) => {
  mock.clock(on, { now: 0 })
  const engine: Engine = { tokens: 50_000 }
  standInForEngine(on, engine)
  await $.session.start(START)
  const usage = { model: 'claude-opus-5-6', input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 8500, cache_creation_input_tokens: 0 }
  engine.usd = 0.4
  engine.turns = 1
  await $.turn.complete({ answer: '', durationMs: 9000, isAborted: false, turnId: 't', reason: 'answer', usage } as never)
  await $.turn.complete({ answer: '', durationMs: 5000, isAborted: false, turnId: 'u', reason: 'answer', usage, agentId: 'a' } as never)
  const ui = await $.ui.mount(bar('desktop'))
  const text = (await ui.findAll({ type: 'Text' })).map(node => node.text)
  expect(text).toContain('20K tokens · 89% cached · 1K out')
  expect(text).toContain('1 turn · 9s')
  expect(await ui.find({ key: 'menu' })).toBeUndefined()
  await ui.unmount()
})

test('the handoff button appears mid-turn at 85% and sends the prompt', async ($, on) => {
  mock.clock(on, { now: 0 })
  const engine: Engine = { tokens: 500_000 }
  const seen = standInForEngine(on, engine)
  await $.session.start(START)
  engine.tokens = 830_000
  await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })
  expect(seen.toasts).toEqual([])
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(seen.toasts).toEqual(['Context: 830K of 967K in use (86%). Hand off to a new chat.'])
  const ui = await $.ui.mount(bar('desktop', { isWorking: true }))
  await ui.press({ key: 'handoff' })
  expect(seen.prompts.length).toBe(1)
  expect(seen.prompts[0]?.wait).toBe(false)
  expect(seen.prompts[0]?.text).toMatch(/docs\/handoffs/)
  expect(await ui.find({ key: 'handoff' })).toBeUndefined()
  await ui.unmount()
})

test('a refused handoff brings the button back', async ($, on) => {
  mock.clock(on, { now: 0 })
  const seen = standInForEngine(on, { tokens: 900_000, drop: 'busy' })
  await $.session.start(START)
  const ui = await $.ui.mount(bar('desktop'))
  await ui.press({ key: 'handoff' })
  expect(await ui.find({ key: 'handoff' })).toBeDefined()
  expect(seen.toasts.some(text => /not sent: busy/.test(text))).toBe(true)
  await ui.unmount()
})

test('a spend warning shows once over the limit and leaves by itself', async ($, on) => {
  const clock = mock.clock(on, { now: 0 })
  const engine: Engine = { tokens: 50_000, ponytail: PONYTAIL }
  const seen = standInForEngine(on, engine)
  await $.session.start(START)
  await clock.advance(60_000)
  await $.session.measure({ context: { window: 1, tokens: 1 }, rateLimits: [], cost: { usd: 2.63 }, changed: ['cost'] } as never)
  const ui = await $.ui.mount(bar('desktop'))
  expect((await ui.find({ type: 'Text', text: /^⚠/ }))?.text).toBe('⚠ $2.63 in 5 min (limit $2.00), $2.63/min')
  expect(seen.toasts.length).toBe(1)
  await clock.advance(6 * 60_000)
  expect(await ui.find({ type: 'Text', text: /^⚠/ })).toBeUndefined()
  await ui.unmount()
})

test('/clear starts over', async ($, on) => {
  mock.clock(on, { now: 0 })
  standInForEngine(on, { tokens: 246_000, ponytail: PONYTAIL })
  await $.session.start(START)
  await $.session.end({ reason: 'clear' } as never)
  const ui = await $.ui.mount(bar('desktop'))
  expect(await ui.find({ type: 'Text' })).toBeUndefined()
  await ui.unmount()
})

test('the agents button counts active agents, opens the map, and needs the agents-panel mod', async ($, on) => {
  mock.clock(on, { now: 0 })
  const engine: Engine = { tokens: 50_000 }
  const seen = standInForEngine(on, engine)
  await $.session.start(START)
  const labelFor = async (agents?: string[]) => {
    engine.agents = agents
    const ui = await $.ui.mount(bar('desktop'))
    const label = (await ui.find({ key: 'agents' }))?.text
    await ui.unmount()
    return label
  }
  expect(await labelFor()).toBeUndefined()
  expect(await labelFor(['completed', 'failed'])).toMatch(/Agents/)
  expect(await labelFor(['running', 'killed'])).toMatch(/● 1 agent$/)
  expect(await labelFor(['running', 'waiting', 'completed'])).toMatch(/● 2 agents/)
  const ui = await $.ui.mount(bar('desktop'))
  await ui.press({ key: 'agents' })
  expect([seen.asked, seen.commands.length]).toEqual([1, 0])
  await ui.unmount()
})

test('a press answers at once while the command waits for the turn to end', async ($, on) => {
  mock.clock(on, { now: 0 })
  const seen = standInForEngine(on, { tokens: 50_000, ponytail: PONYTAIL, isBusy: true })
  await $.session.start(START)
  const ui = await $.ui.mount(bar('desktop', { isWorking: true }))
  await ui.press({ key: 'menu' })
  await ui.press({ key: 'level-ultra' })
  expect(seen.toasts).toEqual(['This runs when the current turn ends'])
  await ui.unmount()
})
