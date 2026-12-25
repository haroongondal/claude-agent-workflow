import { describe, expect, mock, test } from 'claude-code/testing'
import type { AgentInfo, On } from 'claude-code'

import { grouped, namesOf } from '../hooks/coord'
import { cardWidth, inOrder, summary, trimmed, withoutEnded } from '../hooks/map'
import { SPLIT_PROMPT } from '../hooks/parallel'
import { NO_WORK, withEdit, withLock } from '../hooks/work'
import type { Agent } from '../types'

const FILE = '/Users/me/app/src/shared.ts'

const agent = (id: string, more: Partial<AgentInfo> = {}): AgentInfo => ({
  id,
  description: `Agent ${id}`,
  type: 'general-purpose',
  status: 'running',
  kind: 'local_agent',
  taskStatus: 'running',
  label: '',
  startTime: 100,
  cwd: '/Users/me/app',
  tokenCount: 45_200,
  tokenSamples: [],
  hasRow: true,
  ...more,
} as AgentInfo)

const PANE = {
  plugin: 'agents-panel',
  component: 'Pane',
  requestId: 'agents-panel',
  props: {
    title: 'Agents',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

type Engine = { agents: AgentInfo[]; files?: Record<string, string>; isPlaced?: boolean; spawns?: string; viewDeny?: string; drop?: string }

function standInForEngine(on: On, engine: Engine) {
  const seen = { toasts: [] as string[], opens: 0, lists: 0, panes: [] as { id: string }[], views: [] as unknown[], prompts: [] as string[] }
  const files = engine.files ?? {}
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'me-session' }))
  on('session.end', () => ({ sessionId: 's' }))
  on('command.register', () => ({ value: { command: 'agents-panel' } }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/Users/me' : undefined }))
  on('fs.exists', (_, e) => ({ value: e.path in files }))
  on('fs.read', (_, e) => ({ value: files[e.path] ?? '' }) as never)
  on('fs.list', (_, e) => ({
    value: Object.keys(files)
      .filter(path => path.startsWith(`${e.path}/`))
      .map(path => ({ name: path.slice(path.lastIndexOf('/') + 1), kind: 'file' as const, size: 1, mtimeMs: 0 })) as never,
  }))
  on('agent.list', () => {
    seen.lists += 1
    return { value: engine.agents }
  })
  on('agent.spawn', () => ({ model: 'haiku', agentId: engine.spawns }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('prompt.submit', (_, { text }) => {
    seen.prompts.push(text)
    return engine.drop === undefined ? { text } : { drop: engine.drop }
  })
  on('ui.view', (_, e) => {
    seen.views.push(e)
    return { value: engine.viewDeny === undefined ? {} : { deny: engine.viewDeny } } as never
  })
  on('tool.call', () => ({ result: {} }))
  on('ui.panes', () => ({ value: seen.panes as never }))
  on('ui.open', (_, e) => {
    seen.opens += 1
    seen.panes = [{ id: e.id }]
    return { value: engine.isPlaced === false ? { isPlaced: false, reason: 'too narrow' } : { isPlaced: true } } as never
  })
  on('ui.toast', (_, e) => {
    seen.toasts.push(String(e.text))
    return { value: undefined }
  })

  return seen
}

describe('which edits clash', () => {
  const byA = withEdit(NO_WORK, FILE, 'a', 200, [agent('a'), agent('b')])

  test('two agents at work on one file', async () => {
    expect(withEdit(byA, FILE, 'b', 300, [agent('a'), agent('b')]).clashes).toEqual({
      [FILE]: { a: 'Agent a', b: 'Agent b' },
    })
  })

  test('not an agent that edits after the first one ended', async () => {
    expect(withEdit(byA, FILE, 'b', 300, [agent('a', { status: 'completed' }), agent('b')]).clashes).toEqual({})
  })

  test('not the same agent twice, nor two agents on two files', async () => {
    expect(withEdit(byA, FILE, 'a', 300, [agent('a')]).clashes).toEqual({})
    expect(withEdit(byA, '/other.ts', 'b', 300, [agent('a'), agent('b')]).clashes).toEqual({})
  })

  test('this chat only when it edits while the agent runs', async () => {
    const before = withEdit(NO_WORK, FILE, 'main', 50, [])
    expect(withEdit(before, FILE, 'a', 200, [agent('a')]).clashes).toEqual({})
    const during = withEdit(NO_WORK, FILE, 'main', 150, [agent('a')])
    expect(withEdit(during, FILE, 'a', 200, [agent('a')]).clashes[FILE]).toEqual({ main: 'this chat', a: 'Agent a' })
    expect(withEdit(byA, FILE, 'main', 300, [agent('a')]).clashes[FILE]).toEqual({ a: 'Agent a', main: 'this chat' })
  })

  test('not agents that both took a filelock on the file', async () => {
    const lock = `/x/filelock acquire ${FILE} me`
    const one = withLock(byA, 'a', lock)
    expect(Object.keys(withEdit(one, FILE, 'b', 300, [agent('a'), agent('b')]).clashes)).toEqual([FILE])
    expect(withEdit(withLock(one, 'b', lock), FILE, 'b', 300, [agent('a'), agent('b')]).clashes).toEqual({})
  })
})

test('a clash is toasted once, shown on every surface, and dismissed', async ($, on) => {
  mock.clock(on, { now: 200 })
  const seen = standInForEngine(on, { agents: [agent('a'), agent('b')] })
  const edit = { tool: 'Edit', file_path: FILE, old_string: 'x', new_string: 'y' } as const
  await $.tool.call({ ...edit, agentId: 'a' } as never)
  expect(seen.toasts).toEqual([])
  await $.tool.call({ ...edit, agentId: 'b' } as never)
  await $.tool.call({ ...edit, agentId: 'a' } as never)
  expect(seen.toasts).toEqual(['Two agents on shared.ts: Agent a and Agent b'])

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /Agent a and Agent b/ })).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'dismiss' })
  expect(await ui.find({ type: 'Text', text: /Two agents on one file/ })).toBeUndefined()
  await ui.unmount()
})

test('the panel opens by itself once, when a second agent starts', async ($, on) => {
  mock.clock(on, { now: 200 })
  const engine: Engine = { agents: [agent('a')], isPlaced: false }
  const seen = standInForEngine(on, engine)
  const spawn = { prompt: 'x', description: 'x', subagentType: 'general-purpose' } as never
  await $.agent.spawn(spawn)
  expect(seen.opens).toBe(0)
  engine.agents = [agent('a'), agent('b')]
  await $.agent.spawn(spawn)
  await $.agent.spawn(spawn)
  expect(seen.opens).toBe(1)
  expect(seen.toasts).toEqual(['Agents are running in parallel. /agents-panel shows them.'])
})

test('it lists agents, claims and queues, and stops polling once closed', async ($, on) => {
  const clock = mock.clock(on, { now: 7_200_000 })
  const entry = (sid: string, state: string, since: number, note = '') => ({ sid, state, since, note })
  const seen = standInForEngine(on, {
    agents: [agent('a', { startTime: 7_200_000 - 130_000 }), agent('b', { status: 'completed' })],
    files: {
      '/Users/me/.claude/coord/queues.json': JSON.stringify({
        '/Users/me/site': [entry('other-session', 'hold', 3600, 'building'), entry('me-session', 'wait', 7140)],
        'device:XYZ': [entry('0123456789', 'hold', 7190)],
        '/Users/me/site-ui': [entry('other-session', 'hold', 3600, 'building'), entry('me-session', 'wait', 7140)],
      }),
      '/Users/me/.claude/sessions/1.json': JSON.stringify({ sessionId: 'other-session', name: 'Site build' }),
      '/Users/me/.claude/sessions/2.json': JSON.stringify({ sessionId: 'me-session', name: 'Panel work' }),
    },
  })
  await $.command.run({ command: 'agents-panel', args: '', origin: { kind: 'human' }, presentation: { columns: 80 } } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const text = (await ui.findAll({ type: 'Text' })).map(node => node.text)
  const at = (words: string) => text.findIndex(line => line === words || line.startsWith(`${words} `))
  const order = ['Agents', '1 running · 45K tokens', 'This chat', '● Agent a', 'running · 2m · 45K', 'Claims and queues',
    'site, site-ui', 'Site build', 'has it · 1h 0m', 'building', 'Panel work (this chat)', 'waiting · 1m', 'device:XYZ',
    '01234567', 'has it · 10s'].map(at)
  expect(order.includes(-1)).toBe(false)
  expect(order).toEqual([...order].sort((a, b) => a - b))
  await ui.unmount()

  await clock.advance(6000)
  const whileOpen = seen.lists
  expect(whileOpen).toBeGreaterThan(1)
  seen.panes = []
  await clock.advance(30_000)
  expect(seen.lists).toBe(whileOpen)
})

test('broken queues are reported, not shown as empty', async ($, on) => {
  mock.clock(on, { now: 200 })
  standInForEngine(on, { agents: [], files: { '/Users/me/.claude/coord/queues.json': '{oops' } })
  await $.command.run({ command: 'agents-panel', args: '', origin: { kind: 'human' }, presentation: { columns: 80 } } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Could not read coord/ })).toBeDefined()
  await ui.unmount()
})

const known = (id: string, parentId: string | null, more: Partial<Agent> = {}): Agent => ({
  id,
  parentId,
  name: `Agent ${id}`,
  status: 'running',
  startTime: 0,
  endTime: null,
  tokens: 0,
  isListed: true,
  ...more,
})

describe('the map', () => {
  test('subagents follow the agent that started them, and one whose parent is gone moves to the top', async () => {
    const agents = [known('a', null), known('b', 'a1'), known('a1', 'a'), known('c', 'gone')]
    expect(inOrder(agents).map(({ agent, depth }) => [agent.id, depth])).toEqual([['a', 0], ['a1', 1], ['b', 2], ['c', 0]])
  })

  test('clearing keeps active agents and the ended ones they hang from', async () => {
    const over = { status: 'completed' }
    const agents = [known('a', null, over), known('b', 'a'), known('c', 'a', over), known('d', null, { status: 'failed' })]
    expect(withoutEnded(agents).map(({ id }) => id)).toEqual(['a', 'b'])
  })

  test('the header counts by status and adds up tokens', async () => {
    const agents = [known('a', null, { tokens: 1500 }), known('b', null, { status: 'completed', tokens: 2000 }), known('c', null)]
    expect(summary(agents)).toBe('2 running · 1 done · 4K tokens')
  })

  test('cards share the width by levels, within limits', async () => {
    const three = [known('a', null), known('b', 'a'), known('c', 'b')]
    expect([cardWidth(110, three), cardWidth(300, three), cardWidth(40, three)]).toEqual([29, 30, 15])
    const five = [...three, known('d', 'c'), known('e', 'd')]
    expect(12 + 5 * (3 + cardWidth(106, five))).toBeLessThan(106)
  })

  test('only finished agents leave a long history', async () => {
    const agents = [known('lead', null), ...Array.from({ length: 45 }, (_, i) => known(`w${i}`, 'lead', { status: 'completed' }))]
    const kept = trimmed(agents)
    expect([kept.length, kept[0]?.id, kept[1]?.id]).toEqual([40, 'lead', 'w6'])
  })
})

test('an agent stays on the map after the engine forgets it, and its button opens it', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  const engine: Engine = { agents: [], spawns: 'a' }
  const seen = standInForEngine(on, engine)
  await $.agent.spawn({ prompt: 'x', description: 'Lead', subagentType: 'general-purpose' } as never)
  engine.spawns = 'b'
  await $.agent.spawn({ prompt: 'x', description: 'Worker', subagentType: 'general-purpose', parentAgentId: 'a' } as never)
  await clock.advance(4000)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer', agentId: 'b' } as never)

  const terminal = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await terminal.find({ type: 'Text', text: '1 running · 1 done · 0K tokens' })).toBeDefined()
  expect(await terminal.find({ type: 'Text', text: 'done · 4s' })).toBeDefined()
  await terminal.unmount()

  for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ key: 'b' })).toBeDefined()
    await ui.unmount()
  }
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'b' })
  await ui.press({ key: 'main' })
  expect(seen.views).toEqual([{ agentId: 'b' }, {}])
  engine.viewDeny = 'gone'
  await ui.press({ key: 'b' })
  expect(seen.toasts).toContain('Could not open it: gone')
  await ui.press({ key: 'clear' })
  expect(await ui.find({ key: 'b' })).toBeUndefined()
  expect(await ui.find({ key: 'a' })).toBeDefined()
  await $.session.end({ reason: 'clear' } as never)
  expect(await ui.find({ key: 'a' })).toBeUndefined()
  await ui.unmount()
})

test('an agent woken again keeps its first start time', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  const engine: Engine = { agents: [agent('a', { startTime: 1000 })] }
  standInForEngine(on, engine)
  await $.command.run({ command: 'agents-panel', args: '', origin: { kind: 'human' }, presentation: { columns: 80 } } as never)
  engine.agents = [agent('a', { startTime: 9000 })]
  await clock.advance(9000)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'running · 9s · 45K' })).toBeDefined()
  await ui.unmount()
})

test('an agent that leaves the list while running counts as ended, but a workflow agent does not', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  const engine: Engine = { agents: [agent('a', { startTime: 1000 })], spawns: 'from-workflow' }
  standInForEngine(on, engine)
  await $.agent.spawn({ prompt: 'x', description: 'Step', subagentType: 'general-purpose' } as never)
  await $.command.run({ command: 'agents-panel', args: '', origin: { kind: 'human' }, presentation: { columns: 80 } } as never)
  engine.agents = []
  await clock.advance(6000)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: '1 running · 1 done · 45K tokens' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'done · 3s · 45K' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'running · 6s' })).toBeDefined()
  await ui.unmount()
})

test('with the panel closed, a lead waiting for its own agents and a woken agent still count as active', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  const engine: Engine = { agents: [agent('lead')], spawns: 'lead' }
  standInForEngine(on, engine)
  await $.agent.spawn({ prompt: 'x', description: 'Lead', subagentType: 'general-purpose' } as never)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer', agentId: 'lead' } as never)
  engine.agents = [agent('lead', { status: 'waiting' })]
  await clock.advance(1000)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: '1 waiting · 45K tokens' })).toBeDefined()
  engine.agents = [agent('lead', { status: 'completed' }), agent('old')]
  await $.turn.start({ text: '', turnId: 'u', agentId: 'old' } as never)
  await clock.advance(1000)
  expect(await ui.find({ type: 'Text', text: '1 done · 1 running · 90K tokens' })).toBeDefined()
  await ui.unmount()
})

test('claims: contested ones first, and one folder named once', async () => {
  const holder = (name: string, state: 'hold' | 'wait' = 'hold') => ({ name, isMe: false, state, since: 0, note: '' })
  const claims = [
    { key: '/Users/me/a', queue: [holder('x')] },
    { key: 'device:1', queue: [holder('y'), holder('z', 'wait')] },
    { key: '/Users/me/b', queue: [holder('x')] },
  ]
  expect(grouped(claims).map(({ keys }) => keys)).toEqual([['device:1'], ['/Users/me/a', '/Users/me/b']])
  expect(namesOf(['/Users/me/a', '/Users/me/b'], '/Users/me')).toEqual({ names: 'a, b', folder: '/Users/me' })
  expect(namesOf(['/Users/me/d/a', '/x/b'], '/Users/me')).toEqual({ names: '~/d/a, /x/b', folder: '' })
  expect(namesOf(['device:1'], '/Users/me')).toEqual({ names: 'device:1', folder: '' })
})

// Stands in for the session-bar mod: its press raises this value.
const BAR = {
  name: 'session-bar',
  register: (on: On) => {
    on('command.run', { command: 'press' }, async $ => {
      await $.state.set({ plugin: 'session-bar', key: 'agentsAsked' } as never, 1 as never)

      return {}
    })
  },
}

test("the slim bar's button opens the panel", { plugins: [BAR] }, async ($, on) => {
  mock.clock(on, { now: 0 })
  const seen = standInForEngine(on, { agents: [] })
  await $.command.run({ command: 'press', args: '', origin: { kind: 'human' }, presentation: { columns: 80 } } as never)
  expect(seen.opens).toBe(1)
})

test('Run in parallel sends the request, idle and mid-turn, and says when it was not sent', async ($, on) => {
  mock.clock(on, { now: 0 })
  const engine: Engine = { agents: [] }
  const seen = standInForEngine(on, engine)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'parallel' })
  await $.turn.start({ text: '', turnId: 't' } as never)
  await ui.press({ key: 'parallel' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' } as never)
  engine.drop = 'busy'
  await ui.press({ key: 'parallel' })
  expect(seen.prompts).toEqual([SPLIT_PROMPT, SPLIT_PROMPT, SPLIT_PROMPT])
  expect(seen.toasts.at(-1)).toBe('The request was not sent: busy')
  await ui.unmount()
})
