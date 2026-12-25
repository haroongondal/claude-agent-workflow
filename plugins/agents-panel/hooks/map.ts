import type { Agent } from '../types'

export const ROOT_WIDTH = 12
export const LINK_WIDTH = 3
const CARD = { min: 15, max: 30 }
const KEPT = 40

const STATUS: Record<string, string> = {
  pending: 'starting',
  completed: 'done',
  killed: 'stopped',
}

export type Node = { agent: Agent; children: Node[] }

export const isOver = ({ status }: Pick<Agent, 'status'>) => ['completed', 'failed', 'killed'].includes(status)

export const statusOf = ({ status }: Agent) => STATUS[status] ?? status

export function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) {
    return `${Math.max(0, Math.floor(ms / 1000))}s`
  }

  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export function factsOf(agent: Agent, now: number): string {
  const time = duration((agent.endTime ?? now) - agent.startTime)

  return `${statusOf(agent)} · ${time}${agent.tokens > 0 ? ` · ${Math.round(agent.tokens / 1000)}K` : ''}`
}

// shortcut: past 40 agents the oldest finished ones leave the map; page it if longer histories matter.
export function trimmed(agents: Agent[]): Agent[] {
  const dropped = new Set(agents.filter(isOver).slice(0, Math.max(0, agents.length - KEPT)))

  return agents.filter(agent => !dropped.has(agent))
}

export function treeOf(agents: Agent[]): Node[] {
  const nodes = new Map(agents.map(agent => [agent.id, { agent, children: [] } as Node]))
  const roots: Node[] = []
  for (const node of nodes.values()) {
    const parent = node.agent.parentId === null ? undefined : nodes.get(node.agent.parentId)
    ;(parent?.children ?? roots).push(node)
  }

  return roots
}

export function inOrder(agents: Agent[]): { agent: Agent; depth: number }[] {
  const walk = (nodes: Node[], depth: number): { agent: Agent; depth: number }[] =>
    nodes.flatMap(({ agent, children }) => [{ agent, depth }, ...walk(children, depth + 1)])

  return walk(treeOf(agents), 0)
}

// What stays after "Clear ended": active agents and the ones they hang from.
export function withoutEnded(agents: Agent[]): Agent[] {
  const isKept = ({ agent, children }: Node): boolean => !isOver(agent) || children.some(isKept)
  const walk = (nodes: Node[]): Agent[] => nodes.filter(isKept).flatMap(node => [node.agent, ...walk(node.children)])

  return walk(treeOf(agents))
}

export function summary(agents: Agent[]): string {
  const counts = new Map<string, number>()
  for (const agent of agents) {
    counts.set(statusOf(agent), (counts.get(statusOf(agent)) ?? 0) + 1)
  }
  const tokens = agents.reduce((sum, agent) => sum + agent.tokens, 0)

  return [...[...counts].map(([status, n]) => `${n} ${status}`), `${Math.round(tokens / 1000)}K tokens`].join(' · ')
}

export function cardWidth(columns: number, agents: Agent[]): number {
  const levels = Math.max(1, ...inOrder(agents).map(({ depth }) => depth + 1))

  return Math.min(CARD.max, Math.max(CARD.min, Math.floor((columns - ROOT_WIDTH - levels * LINK_WIDTH) / levels - 0.5)))
}
