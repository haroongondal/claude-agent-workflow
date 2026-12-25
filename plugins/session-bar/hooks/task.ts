import type { TurnUsage } from 'claude-code'

import type { Task, Tokens } from '../types'
import { short } from './context'
import { formatUsd } from './spend'

const BARS = '▁▂▃▄▅▆▇█'

export const NO_TASK: Task = {
  model: '',
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  turns: 0,
  busyMs: 0,
  cost: 0,
  billed: 0,
  turnCosts: [],
}

export function addTokens(tokens: Tokens, usage: TurnUsage): Tokens {
  return {
    input: tokens.input + usage.input_tokens,
    output: tokens.output + usage.output_tokens,
    cacheRead: tokens.cacheRead + usage.cache_read_input_tokens,
    cacheWrite: tokens.cacheWrite + usage.cache_creation_input_tokens,
  }
}

export function withTurn(task: Task, turn: { cost: number; turns: number; durationMs: number; model?: string }): Task {
  // A cost below the last turn's means the engine started its ledger over.
  const spent = turn.cost >= task.billed ? turn.cost - task.billed : turn.cost

  return {
    ...task,
    model: turn.model ?? task.model,
    turns: turn.turns,
    busyMs: task.busyMs + turn.durationMs,
    cost: turn.cost,
    billed: turn.cost,
    turnCosts: [...task.turnCosts, spent].slice(-10),
  }
}

export function modelLabel(model: string): string {
  const match = /claude-([a-z]+)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model)
  if (match === null) {
    return model
  }
  const [, family = '', major = '', minor] = match

  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}${minor === undefined ? '' : `.${minor}`}`
}

export function elapsed(ms: number): string {
  const seconds = Math.round(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) {
    return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds % 60}s`
  }

  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export function sparkline(costs: number[]): string {
  const max = Math.max(...costs)

  return costs.length < 2 || max <= 0 ? '' : costs.map(cost => BARS[Math.round((cost / max) * 7)]).join('')
}

export function costFacts({ cost, turnCosts, turns }: Task): string {
  const last = turnCosts.at(-1)

  return [formatUsd(cost), last !== undefined && `last ${formatUsd(last)}`, turns > 0 && `avg ${formatUsd(cost / turns)}`]
    .filter(Boolean)
    .join(' · ')
}

export function tokenFacts({ tokens }: Task): string {
  const input = tokens.input + tokens.cacheRead + tokens.cacheWrite
  const cached = input === 0 ? 0 : Math.round((tokens.cacheRead / input) * 100)

  return `${short(input + tokens.output)} tokens · ${cached}% cached · ${short(tokens.output)} out`
}

export function timeFacts({ turns, busyMs }: Task): string {
  const average = turns > 1 ? ` · avg ${elapsed(busyMs / turns)}` : ''

  return `${turns} ${turns === 1 ? 'turn' : 'turns'} · ${elapsed(busyMs)}${average}`
}
