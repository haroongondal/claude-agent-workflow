import type { AgentInfo } from 'claude-code'

import type { Work } from '../types'

export const MAIN = 'main'

export const NO_WORK: Work = { edits: {}, clashes: {}, locks: {} }

export const isBusy = ({ status }: AgentInfo) => status === 'pending' || status === 'running' || status === 'waiting'

export const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

export function nameOf(id: string, agents: readonly AgentInfo[]): string {
  const agent = agents.find(one => one.id === id)

  return id === MAIN ? 'this chat' : agent?.description || agent?.name || agent?.type || 'an agent'
}

// shortcut: a lock counts once acquired, even after its release; read the lock folder if that hides a real clash.
const hasLocked = (work: Work, id: string, file: string) => (work.locks[id] ?? '').includes(baseName(file))

export function withLock(work: Work, id: string, command: string): Work {
  return { ...work, locks: { ...work.locks, [id]: `${work.locks[id] ?? ''}\n${command}`.slice(-4000) } }
}

export function withEdit(work: Work, file: string, id: string, at: number, agents: readonly AgentInfo[]): Work {
  const past = work.edits[file] ?? []
  const self = agents.find(agent => agent.id === id)
  const others = past.filter(({ by, at: editedAt }) => {
    const isAtWork = by === MAIN || agents.some(agent => agent.id === by && isBusy(agent))
    const isHandover = self !== undefined && editedAt < self.startTime && (by === MAIN || by === self.parentId)
    const isTakingTurns = hasLocked(work, id, file) && hasLocked(work, by, file)

    return by !== id && isAtWork && !isHandover && !isTakingTurns
  })
  const edits = { ...work.edits, [file]: [...past.filter(({ by }) => by !== id), { by: id, at }] }
  if (others.length === 0) {
    return { ...work, edits }
  }
  const names = Object.fromEntries([...others.map(({ by }) => by), id].map(one => [one, nameOf(one, agents)]))

  return { ...work, edits, clashes: { ...work.clashes, [file]: { ...work.clashes[file], ...names } } }
}
