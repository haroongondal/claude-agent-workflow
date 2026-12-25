import type { EngineInterface } from 'claude-code'

import type { Tokens } from '../types'

export const LEVELS = ['off', 'lite', 'full', 'ultra']

// What ponytail 5.3 keeps for its own band; another version may lack any of it.
type Ponytail = Partial<{
  level: string
  model: string
  cost: number
  turns: number
  turnCosts: number[]
  tokens: Tokens
  busyMs: number
  reused: string[]
  created: string[]
  openCallers: string[]
  tests: { state: string; passed?: number; failed?: number }
}>

export type Fact = { text: string; color?: 'success' | 'warning' | 'error' }

export async function readPonytail($: EngineInterface): Promise<Ponytail | undefined> {
  const { value } = await $.state.get({ plugin: 'ponytail', key: 'band' } as never)

  return value as Ponytail | undefined
}

export async function openBoard($: EngineInterface) {
  const config = (await $.env.get('XDG_CONFIG_HOME')) ?? `${await $.env.get('HOME')}/.config`
  // shortcut: `open` is macOS only; use xdg-open or start if this runs elsewhere.
  const ran = await $.process.run(['open', `${config}/ponytail/band/board.html`]).catch(() => undefined)
  if (ran?.exitCode !== 0) {
    $.ui.toast('Could not open the ponytail board')
  }
}

export function codeFacts({ reused = [], created = [], openCallers = [], tests }: Ponytail): Fact[] {
  const facts: Fact[] = []
  const touched = reused.length + created.length
  if (touched > 0) {
    facts.push({ text: `${Math.round((reused.length / touched) * 100)}% reuse` })
  }
  if (openCallers.length > 0) {
    facts.push({ text: `⚠ ${openCallers.length} callers open`, color: 'warning' })
  }
  if (tests?.state === 'pass') {
    facts.push({ text: `✓ ${tests.passed ?? ''} tests`, color: 'success' })
  } else if (tests?.state === 'fail') {
    facts.push({ text: `✗ ${tests.failed ?? ''} failed`, color: 'error' })
  } else if (tests?.state === 'stale') {
    facts.push({ text: 'no test since change' })
  }

  return facts
}
