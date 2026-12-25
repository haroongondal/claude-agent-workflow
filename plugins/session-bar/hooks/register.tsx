import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Menu, Used } from '../types'
import { activeAgents } from './agents'
import { EMPTY, handoffPrompt, history, inUse, isDue, pastDrops, total } from './context'
import { codeFacts, LEVELS, openBoard, readPonytail } from './ponytail'
import { alertFor, pruneSamples, readWindow, recordSample, sameAlert, settingsFrom, warning, windowMs } from './spend'
import type { Settings } from './spend'
import { addTokens, costFacts, modelLabel, NO_TASK, sparkline, timeFacts, tokenFacts, withTurn } from './task'

const REPLACED = ['ponytail', 'token-hud', 'cost-watcher', 'context-handoff']
const TICK_MS = 15_000
const CLOSED: Menu = { isOpen: false, level: null }

const used = atom({ plugin: 'session-bar', key: 'used' } as const, EMPTY)
const task = atom({ plugin: 'session-bar', key: 'task' } as const, NO_TASK)
const samples = atom({ plugin: 'session-bar', key: 'samples' } as const, [])
const alert = atom({ plugin: 'session-bar', key: 'alert' } as const, null)
const menu = atom({ plugin: 'session-bar', key: 'menu' } as const, CLOSED)
// The agents-panel mod opens its panel each time this goes up.
const agentsAsked = atom({ plugin: 'session-bar', key: 'agentsAsked' } as const, 0)

let ticker: Timer | undefined

async function save($: EngineInterface, change: (value: Used) => Used) {
  let hasCrossed = false
  const now = await update(
    $,
    used,
    before => {
      const after = change(before)
      hasCrossed = !isDue(before) && isDue(after)
      return after
    },
    { lasts: 'transcript' },
  )
  if (hasCrossed) {
    $.ui.toast(`Context: ${[inUse(now), history(now)].filter(Boolean).join(', ')}. Hand off to a new chat.`)
  }
}

// Claude Code passes personal mods by on session.compact when it auto-compacts,
// so past compactions are read from the transcript.
async function scan($: EngineInterface) {
  const { context } = await $.session.usage({ breakdown: 'summary' })
  const sizes = context.breakdown
  if (sizes === undefined) {
    return
  }
  const { transcriptPath } = await $.session.info()
  const found = await $.process
    .run(['grep', '-F', '"subtype":"compact_boundary"', transcriptPath])
    .catch(() => undefined)
  const messages = sizes.categories.find(row => row.id === 'messages')?.tokens ?? 0
  const past = found === undefined ? {} : pastDrops(found.stdout, sizes.totalTokens - messages)
  const limit = sizes.autoCompactThreshold ?? sizes.rawMaxTokens
  await save($, value => {
    const now = { ...value, ...past, limit }
    const isSameWindow = now.compactions === value.compactions && value.live > 0

    return { ...now, live: context.tokens ?? (isSameWindow ? value.live : sizes.totalTokens) }
  })
}

async function watchSpend($: EngineInterface, settings: Settings, usd?: number) {
  const now = await $.clock.now()
  const span = windowMs(settings)
  const held = await update($, samples, list =>
    usd === undefined ? pruneSamples(list, now, span) : recordSample(list, { at: now, usd }, span),
  )
  const next = alertFor(readWindow(held, now, span), settings)
  let isNew = false
  await update($, alert, shown => {
    isNew = shown === null && next !== null
    return sameAlert(shown, next) ? shown : next
  })
  if (isNew && next !== null) {
    $.ui.toast(warning(next, settings))
  }
}

// Not awaited: a command waits for the running turn to end, longer than a press may take.
function runWhenIdle($: EngineInterface, command: string, args = '') {
  void $.command.run({ command, args }).catch((error: unknown) => {
    $.ui.toast(`/${command} did not run: ${error instanceof Error ? error.message : String(error)}`)
  })
}

// A chat already running when this mod loads goes on from ponytail's counts.
async function adoptCounts($: EngineInterface) {
  const past = await readPonytail($)
  if (past?.turns && past.tokens) {
    const { model = '', tokens, turns, busyMs = 0, cost = 0, turnCosts = [] } = past
    await update(
      $,
      task,
      value => (value.turns > 0 ? value : { model, tokens, turns, busyMs, cost, billed: cost, turnCosts: turnCosts.slice(-10) }),
      { lasts: 'transcript' },
    )
  }
}

export const register: Register = (on, options) => {
  const settings = settingsFrom(options)

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await scan($)
    await adoptCounts($)
    await watchSpend($, settings, (await $.session.usage()).cost?.usd)
    ticker ??= $.clock.every(TICK_MS, () => void watchSpend($, settings))

    return started
  })

  on('session.measure', async ($, e, next) => {
    await scan($)
    const usd = e.cost?.usd
    if (usd !== undefined) {
      await update($, task, value => ({ ...value, cost: usd }), { lasts: 'transcript' })
      await watchSpend($, settings, usd)
    }

    return next(e)
  })

  // session.measure waits for the turn to end; a long turn can fill the window before that.
  on('tool.call', async ($, e, next) => {
    const ran = next(e)
    if (e.agentId === undefined) {
      const { tokens } = (await $.session.usage()).context
      if (tokens !== undefined && tokens < (await read($, used)).live) {
        await scan($)
      } else if (tokens !== undefined) {
        await save($, value => ({ ...value, live: tokens }))
      }
    }

    return ran
  })

  on('turn.complete', async ($, e, next) => {
    const { usage } = e
    if (usage !== undefined) {
      await update($, task, value => ({ ...value, tokens: addTokens(value.tokens, usage) }), { lasts: 'transcript' })
    }
    if (e.agentId === undefined) {
      const cost = (await $.session.usage()).cost?.usd ?? 0
      const turn = { cost, turns: await $.session.turns(), durationMs: e.durationMs, model: usage?.model }
      await update($, task, value => withTurn(value, turn), { lasts: 'transcript' })
      await update($, menu, value => ({ ...value, level: null }))
    }

    return next(e)
  })

  on('session.end', { reason: 'clear' }, async ($, e, next) => {
    await save($, ({ limit }) => ({ ...EMPTY, limit }))
    await update($, task, ({ cost, billed }) => ({ ...NO_TASK, cost, billed }), { lasts: 'transcript' })
    await update($, samples, () => [])
    await update($, alert, () => null)

    return next(e)
  })

  // The old rows go only while this bar draws, so a failure here never hides them.
  on('ui.render', { component: 'AbovePromptList' }, async (_, e, next) => {
    const { rows } = e.props
    if (!rows.some(({ plugin }) => plugin === 'session-bar')) {
      return next(e)
    }

    return next({ ...e, props: { ...e.props, rows: rows.filter(({ plugin }) => !REPLACED.includes(plugin)) } })
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    const context = await read($, used)
    if (e.props.hasSurvey || total(context) === 0) {
      return below
    }
    const { Box, Button, Text } = $.ui.resolve(e)
    const now = await read($, task)
    const spend = await read($, alert)
    const { isOpen, level: picked } = await read($, menu)
    const ponytail = await readPonytail($)
    const level = picked ?? ponytail?.level
    const active = await activeAgents($)
    const isHandoffDue = isDue(context)
    const height = e.surface === 'terminal' ? 1 : 0.3
    const share = (tokens: number) => `${Math.round((tokens / Math.max(context.limit ?? 0, total(context))) * 100)}%`

    async function handOff() {
      await save($, value => ({ ...value, handoffAt: total(value) }))
      try {
        const { transcriptPath } = await $.session.info()
        const text = handoffPrompt(context, transcriptPath)
        const sent = await $.prompt.submit(
          e.props.isWorking ? { text, wait: false } : { text, consent: 'Pressed Write handoff' },
        )
        if (sent.drop !== undefined) {
          throw new Error(sent.drop)
        }
      } catch (error) {
        await save($, value => ({ ...value, handoffAt: context.handoffAt }))
        $.ui.toast(`The handoff was not sent: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    async function copy() {
      const lines = [modelLabel(now.model), inUse(context), history(context), costFacts(now), tokenFacts(now), timeFacts(now)]
      const done = await $.ui.copy({ text: lines.filter(Boolean).join('\n'), surface: e.surface })
      $.ui.toast(done.isCopied ? 'Copied' : `Copy failed: ${done.reason}`)
    }

    function queue(command: string, args?: string) {
      runWhenIdle($, command, args)
      if (e.props.isWorking) {
        $.ui.toast('This runs when the current turn ends')
      }
    }

    async function setLevel(name: string) {
      await update($, menu, () => ({ isOpen: false, level: name }))
      queue('ponytail:ponytail', name)
    }

    async function runSkill(command: string) {
      await update($, menu, value => ({ ...value, isOpen: false }))
      queue(command)
    }

    return (
      <Box flexDirection="column">
        <Box alignItems="center" columnGap={2} flexWrap="wrap">
          {now.model !== '' && <Text bold>{modelLabel(now.model)}</Text>}
          <Box width={20} height={height} backgroundColor="promptBorder">
            <Box width={share(context.live)} height={height} backgroundColor={isHandoffDue ? 'warning' : 'success'} />
            {context.dropped > 0 && <Box width={share(context.dropped)} height={height} backgroundColor="inactive" />}
          </Box>
          <Text color={isHandoffDue ? 'warning' : undefined}>{inUse(context)}</Text>
          {history(context) !== '' && <Text dimColor>{history(context)}</Text>}
          <Box flexGrow={1} />
          {isHandoffDue && <Button key="handoff" label="Write handoff" variant="primary" onPress={handOff} />}
          {active !== undefined && (
            <Button
              key="agents"
              plain
              label={active === 0 ? 'Agents' : `● ${active} ${active === 1 ? 'agent' : 'agents'}`}
              onPress={() => update($, agentsAsked, times => times + 1)}
            />
          )}
          {level !== undefined && (
            <Button
              key="menu"
              plain
              label={`${level} ${isOpen ? '▴' : '▾'}`}
              onPress={() => update($, menu, value => ({ ...value, isOpen: !value.isOpen }))}
            />
          )}
        </Box>
        {now.turns > 0 && (
          <Box alignItems="center" columnGap={3} flexWrap="wrap">
            {spend !== null && (
              <Text color="error" bold>
                {warning(spend, settings)}
              </Text>
            )}
            <Text>
              {costFacts(now)} <Text mono>{sparkline(now.turnCosts)}</Text>
            </Text>
            <Text dimColor>{tokenFacts(now)}</Text>
            <Text dimColor>{timeFacts(now)}</Text>
            {codeFacts(ponytail ?? {}).map(({ text, color }) => (
              <Text color={color} dimColor={color === undefined}>
                {text}
              </Text>
            ))}
          </Box>
        )}
        {isOpen && (
          <Box alignItems="center" columnGap={1} flexWrap="wrap">
            {LEVELS.map(name => (
              <Button
                key={`level-${name}`}
                label={name}
                {...(name === level ? { variant: 'primary' as const } : { plain: true as const })}
                onPress={() => setLevel(name)}
              />
            ))}
            <Box flexGrow={1} />
            <Button key="copy" plain label="Copy" onPress={copy} />
            <Button key="review" plain label="Review" onPress={() => runSkill('ponytail:ponytail-review')} />
            <Button key="audit" plain label="Audit" onPress={() => runSkill('ponytail:ponytail-audit')} />
            <Button key="board" plain label="Board" onPress={() => openBoard($)} />
          </Box>
        )}
        {below}
      </Box>
    )
  })
}
