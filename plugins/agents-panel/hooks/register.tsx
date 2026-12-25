import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Agent, Board, Holder } from '../types'
import { grouped, namesOf, readClaims } from './coord'
import {
  cardWidth,
  duration,
  factsOf,
  inOrder,
  isOver,
  LINK_WIDTH,
  ROOT_WIDTH,
  summary,
  treeOf,
  trimmed,
  withoutEnded,
} from './map'
import type { Node } from './map'
import { SPLIT_PROMPT } from './parallel'
import { baseName, isBusy, MAIN, nameOf, NO_WORK, withEdit, withLock } from './work'

const PANE = 'agents-panel'
const POLL_MS = 3000
const SETTLE_MS = 1000
const EMPTY: Board = { now: 0, home: '', agents: [], claims: [] }
const STATES: Record<Holder['state'], string> = {
  hold: 'has it',
  lent: 'lent it out',
  borrow: 'borrowing',
  wait: 'waiting',
}
const COLORS: Record<string, 'suggestion' | 'warning' | 'success' | 'error' | 'inactive'> = {
  running: 'suggestion',
  pending: 'warning',
  waiting: 'warning',
  completed: 'success',
  failed: 'error',
}
// A hairline: about one pixel across a cell, and down a row.
const LINE = { across: 0.13, down: 0.06 }

const work = atom({ plugin: 'agents-panel', key: 'work' } as const, NO_WORK)
const board = atom({ plugin: 'agents-panel', key: 'board' } as const, EMPTY)
const hasOpened = atom({ plugin: 'agents-panel', key: 'hasOpened' } as const, false)
const isWorking = atom({ plugin: 'agents-panel', key: 'isWorking' } as const, false)

async function refresh($: EngineInterface) {
  const home = (await $.env.get('HOME')) ?? ''
  const [now, agents, claims] = await Promise.all([$.clock.now(), $.agent.list(), readClaims($, home)])
  await update($, board, before => {
    const known = new Map(before.agents.map(agent => [agent.id, agent]))
    for (const { id, status, startTime, parentId = null, tokenCount: tokens } of agents) {
      const old = known.get(id)
      // Ended before this panel knew it, or cleared from it.
      if (old === undefined && isOver({ status })) {
        continue
      }
      known.set(id, {
        id,
        parentId,
        name: nameOf(id, agents),
        status,
        // An agent woken again gets a new start time from the engine.
        startTime: Math.min(old?.startTime ?? startTime, startTime),
        endTime: isOver({ status }) ? (old?.endTime ?? now) : null,
        tokens,
        isListed: true,
      })
    }
    // The engine can drop an agent before its end was seen; a workflow's agents are never listed.
    for (const agent of known.values()) {
      if (agent.isListed && !isOver(agent) && !agents.some(({ id }) => id === agent.id)) {
        known.set(agent.id, { ...agent, status: 'completed', endTime: now })
      }
    }

    return { now, home, claims, agents: trimmed([...known.values()]) }
  })
}

let timer: Timer | undefined

async function poll($: EngineInterface) {
  const panes = await $.ui.panes()
  if (panes.some(({ id }) => id === PANE)) {
    await refresh($)
  } else {
    timer?.cancel()
    timer = undefined
  }
}

async function open($: EngineInterface) {
  await refresh($)
  const opened = await $.ui.open({ id: PANE, title: 'Agents' })
  timer ??= $.clock.every(POLL_MS, () => void poll($))

  return opened.isPlaced
}

// Not awaited by the press: an idle-only prompt can wait longer than a press may take.
async function splitTask($: EngineInterface) {
  const isMidTurn = await read($, isWorking)
  const text = SPLIT_PROMPT
  const sent = $.prompt.submit(isMidTurn ? { text, wait: false } : { text, consent: 'Pressed Run in parallel' })
  $.ui.toast('Asked Claude to split the task across agents')
  void sent
    .then(({ drop }) => drop !== undefined && $.ui.toast(`The request was not sent: ${drop}`))
    .catch((error: unknown) => {
      $.ui.toast(`The request was not sent: ${error instanceof Error ? error.message : String(error)}`)
    })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: PANE,
      description: 'Show a map of agents, with coord claims and queues, in a panel',
      immediate: true,
    })
    // session-bar shows its agents button only once this has a value.
    await refresh($)
    if ((await $.ui.panes()).some(({ id }) => id === PANE)) {
      await open($)
    }

    return next(e)
  })

  on('command.run', { command: PANE }, async $ =>
    (await open($)) ? {} : { text: 'The agents panel has no room to open here.' },
  )

  // session-bar's agents button; a command from it would wait for the running turn to end.
  on('state.set', { plugin: 'session-bar', key: 'agentsAsked' } as never, async ($, e, next) => {
    const set = await next(e)
    await open($)

    return set
  })

  on('agent.spawn', async ($, e, next) => {
    const spawned = await next(e)
    const { agentId: id } = spawned
    if (id !== undefined) {
      const startTime = await $.clock.now()
      const { description, subagentType, parentAgentId: parentId = null } = e
      const agent = { id, parentId, name: description || subagentType, status: 'running', startTime, endTime: null, tokens: 0, isListed: false }
      await update($, board, value => ({
        ...value,
        now: startTime,
        agents: trimmed([...value.agents.filter(one => one.id !== id), agent]),
      }))
    }
    if (!(await read($, hasOpened)) && (await $.agent.list()).filter(isBusy).length > 1) {
      await update($, hasOpened, () => true)
      if (!(await open($))) {
        $.ui.toast(`Agents are running in parallel. /${PANE} shows them.`)
      }
    }

    return spawned
  })

  // An agent woken by a message starts a turn with no spawn.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await update($, isWorking, () => true)
    } else {
      $.clock.after(SETTLE_MS, () => void refresh($))
    }

    return next(e)
  })

  // The engine drops a finished agent from its list, so its end is noted here.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const { agentId, reason } = e
    if (agentId === undefined) {
      await update($, isWorking, () => false)
    } else {
      const [endTime, agents] = await Promise.all([$.clock.now(), $.agent.list()])
      const status = reason === 'answer' ? 'completed' : reason === 'aborted' ? 'killed' : 'failed'
      const tokens = agents.find(({ id }) => id === agentId)?.tokenCount
      await update($, board, value => ({
        ...value,
        now: endTime,
        agents: value.agents.map(agent =>
          agent.id === agentId ? { ...agent, status, endTime, tokens: tokens ?? agent.tokens } : agent,
        ),
      }))
      // By then the list says whether it ended or waits for its own agents.
      $.clock.after(SETTLE_MS, () => void refresh($))
    }

    return done
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError) {
      return ran
    }
    const id = e.agentId ?? MAIN
    if (e.tool === 'Bash' && /filelock[\s\S]*acquire/.test(e.command)) {
      const { command } = e
      await update($, work, value => withLock(value, id, command))
    }
    if (e.tool === 'Edit' || e.tool === 'Write' || e.tool === 'NotebookEdit') {
      const file = e.tool === 'NotebookEdit' ? e.notebook_path : e.file_path
      const [now, agents] = await Promise.all([$.clock.now(), $.agent.list()])
      let isNew = false
      const { clashes } = await update($, work, before => {
        const after = withEdit(before, file, id, now, agents)
        isNew = Object.keys(after.clashes[file] ?? {}).length > Object.keys(before.clashes[file] ?? {}).length
        return after
      })
      if (isNew) {
        $.ui.toast(`Two agents on ${baseName(file)}: ${Object.values(clashes[file] ?? {}).join(' and ')}`)
      }
    }

    return ran
  })

  on('session.end', { reason: 'clear' }, async ($, e, next) => {
    await update($, work, () => NO_WORK)
    await update($, board, value => ({ ...value, agents: [] }))

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const { now, home, agents, claims } = await read($, board)
    const { edits, clashes } = await read($, work)
    const isDesktop = e.surface === 'desktop'
    const clashing = new Set(Object.values(clashes).flatMap(names => Object.keys(names)))
    const width = cardWidth(e.props.bodyColumns, agents)
    const viewed = e.props.view.agentId
    const filesOf = (id: string) =>
      Object.keys(edits)
        .filter(file => edits[file]?.some(({ by }) => by === id))
        .map(baseName)
        .join(', ')

    async function view(agentId?: string) {
      const { deny } = await $.ui.view(agentId === undefined ? {} : { agentId })
      if (deny !== undefined) {
        $.ui.toast(`Could not open it: ${deny}`)
      }
    }

    const dot = ({ status }: Pick<Agent, 'status'>) => <Text color={COLORS[status] ?? 'inactive'}>●</Text>

    function borderOf(agent: Agent) {
      if (clashing.has(agent.id)) {
        return 'warning'
      }

      return agent.status === 'running' ? 'suggestion' : agent.status === 'failed' ? 'error' : 'promptBorder'
    }

    function card(agent: Agent) {
      const files = filesOf(agent.id)

      return (
        <Button key={agent.id} plain label={`${agent.name}, ${factsOf(agent, now)}`} onPress={() => view(agent.id)}>
          <Box
            key={`card-${agent.id}`}
            flexDirection="column"
            width={width}
            paddingX={1}
            paddingY={0.2}
            borderStyle="round"
            borderColor={borderOf(agent)}
            backgroundColor={viewed === agent.id ? 'userMessageBackground' : undefined}
            hover={{ borderColor: 'text' }}
          >
            <Text bold={!isOver(agent)} wrap="truncate-end">
              {dot(agent)} {agent.name}
            </Text>
            <Text dimColor size="caption" wrap="truncate-end">
              {factsOf(agent, now)}
            </Text>
            {files !== '' && (
              <Text dimColor size="caption" wrap="truncate-end">
                ✎ {files}
              </Text>
            )}
          </Box>
        </Button>
      )
    }

    const stem = (columns: number) => (
      <Box width={columns} height={LINE.down} alignSelf="center" flexShrink={0} backgroundColor="promptBorder" />
    )

    // The upright runs past each child but the first's top half and the last's bottom half.
    const upright = (hasLine: boolean) => (
      <Box width={LINE.across} flexGrow={1} backgroundColor={hasLine ? 'promptBorder' : undefined} />
    )

    function branch(nodes: Node[]) {
      return (
        <Box flexDirection="row" alignItems="stretch">
          {stem(LINK_WIDTH / 2)}
          <Box flexDirection="column">
            {nodes.map(({ agent, children }, index) => (
              <Box flexDirection="row" alignItems="stretch">
                <Box flexDirection="column" flexShrink={0}>
                  {upright(index > 0)}
                  {upright(index < nodes.length - 1)}
                </Box>
                {stem(LINK_WIDTH / 2)}
                <Box flexDirection="row" alignItems="center" paddingY={0.2}>
                  {card(agent)}
                  {children.length > 0 && branch(children)}
                </Box>
              </Box>
            ))}
          </Box>
        </Box>
      )
    }

    const map = (
      <Box overflowX="scroll">
        <Box flexDirection="row" alignItems="center">
          <Button key="main" plain label="This chat" onPress={() => view()}>
            <Box
              key="card-main"
              flexDirection="column"
              width={ROOT_WIDTH}
              paddingX={1}
              paddingY={0.2}
              borderStyle="round"
              borderColor="promptBorder"
              backgroundColor={viewed === undefined ? 'userMessageBackground' : undefined}
              hover={{ borderColor: 'text' }}
            >
              <Text bold>This chat</Text>
              <Text dimColor size="caption">
                {agents.length} {agents.length === 1 ? 'agent' : 'agents'}
              </Text>
            </Box>
          </Button>
          {branch(treeOf(agents))}
        </Box>
      </Box>
    )

    const list = (
      <Box flexDirection="column">
        {inOrder(agents).map(({ agent, depth }) => (
          <Box paddingLeft={depth * 2}>
            <Button key={agent.id} plain onPress={() => view(agent.id)}>
              {dot(agent)} {agent.name}{' '}
              <Text dimColor>
                {factsOf(agent, now)}
                {filesOf(agent.id) === '' ? '' : ` · ✎ ${filesOf(agent.id)}`}
              </Text>
            </Button>
          </Box>
        ))}
      </Box>
    )

    const frame = isDesktop ? ({ borderStyle: 'round', borderColor: 'promptBorder', paddingX: 1, paddingY: 0.3 } as const) : {}

    return (
      <Box flexDirection="column" gap="md">
        {Object.keys(clashes).length > 0 && (
          <Box flexDirection="column" {...frame} {...(isDesktop && { borderColor: 'warning' as const })}>
            <Box alignItems="center">
              <Text color="warning" bold>
                Two agents on one file
              </Text>
              <Box flexGrow={1} />
              <Button
                key="dismiss"
                plain
                label="Dismiss"
                onPress={async () => {
                  await update($, work, value => ({ ...value, clashes: {} }))
                }}
              />
            </Box>
            {Object.entries(clashes).map(([file, names]) => (
              <Text>
                {baseName(file)} <Text dimColor>{Object.values(names).join(' and ')}</Text>
              </Text>
            ))}
          </Box>
        )}
        <Box flexDirection="column" gap={isDesktop ? 'sm' : undefined}>
          <Box alignItems="center" columnGap={1}>
            <Text bold>Agents</Text>
            {agents.length > 0 && <Text dimColor>{summary(agents)}</Text>}
            <Box flexGrow={1} />
            <Button key="parallel" label="Run in parallel" onPress={() => splitTask($)} />
            {agents.some(isOver) && (
              <Button
                key="clear"
                plain
                dimColor
                label="Clear ended"
                onPress={() => update($, board, value => ({ ...value, agents: withoutEnded(value.agents) }))}
              />
            )}
          </Box>
          {agents.length === 0 && <Text dimColor>None yet. They show here when Claude starts one.</Text>}
          {agents.length > 0 && (isDesktop ? map : list)}
        </Box>
        <Box flexDirection="column" gap={isDesktop ? 'sm' : undefined}>
          <Text bold>Claims and queues</Text>
          {claims === null && <Text color="warning">Could not read coord's queues.</Text>}
          {claims?.length === 0 && <Text dimColor>Nothing is claimed.</Text>}
          {grouped(claims ?? []).map(({ keys, queue }) => {
            const { names, folder } = namesOf(keys, home)

            return (
              <Box flexDirection="column" {...frame}>
                <Text bold={isDesktop}>
                  {names} {folder !== '' && <Text dimColor weight="regular">in {folder}</Text>}
                </Text>
                {queue.map(({ name, isMe, state, since, note }) => (
                  <Box columnGap={1}>
                    <Text color={state === 'wait' ? 'warning' : 'success'}>●</Text>
                    <Box flexDirection="column" flexGrow={1}>
                      <Box columnGap={1}>
                        <Text wrap="truncate-end">{isMe ? `${name} (this chat)` : name}</Text>
                        <Box flexGrow={1} />
                        <Text color={state === 'wait' ? 'warning' : undefined} dimColor={state !== 'wait'}>
                          {STATES[state]} · {duration(now - since)}
                        </Text>
                      </Box>
                      {note !== '' && (
                        <Text dimColor size="caption">
                          {note}
                        </Text>
                      )}
                    </Box>
                  </Box>
                ))}
              </Box>
            )
          })}
        </Box>
      </Box>
    )
  })
}
