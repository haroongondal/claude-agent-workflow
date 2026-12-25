import type { EngineInterface } from 'claude-code'

import type { Board, Claim, Holder } from '../types'

type Entry = Pick<Holder, 'state' | 'since' | 'note'> & { sid: string }

async function sessionNames($: EngineInterface, folder: string) {
  const files = (await $.fs.list(folder)).filter(({ name }) => name.endsWith('.json'))
  const sessions = await Promise.all(
    files.map(async ({ name }) => JSON.parse(await $.fs.read(`${folder}/${name}`)) as { sessionId: string; name?: string }),
  )

  return new Map(sessions.map(({ sessionId, name }) => [sessionId, name]))
}

// One entry for the claims that the same sessions hold for the same reason.
export function grouped(claims: Claim[]): { keys: string[]; queue: Holder[] }[] {
  const groups = new Map<string, { keys: string[]; queue: Holder[] }>()
  for (const { key, queue } of claims) {
    const same = JSON.stringify(queue.map(({ name, state, note }) => [name, state, note]))
    const group = groups.get(same) ?? { keys: [], queue }
    group.keys.push(key)
    groups.set(same, group)
  }

  return [...groups.values()].sort((a, b) => b.queue.length - a.queue.length)
}

// Bare names where every path sits in one folder, with that folder once.
export function namesOf(keys: string[], home: string): { names: string; folder: string } {
  const short = (path: string) => (home !== '' && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path)
  const folders = new Set(keys.map(key => (key.startsWith('/') ? key.slice(0, key.lastIndexOf('/')) : '')))
  const [folder = ''] = folders

  return folders.size > 1 || folder === ''
    ? { names: keys.map(short).join(', '), folder: '' }
    : { names: keys.map(key => key.slice(folder.length + 1)).join(', '), folder: short(folder) }
}

// Reads coord's file directly: its `status` command rewrites the queues each time.
// shortcut: a crashed session's claim shows until coord's next command drops it; check pids if that misleads.
export async function readClaims($: EngineInterface, home: string): Promise<Board['claims']> {
  const file = `${(await $.env.get('COORD_DIR')) ?? `${home}/.claude/coord`}/queues.json`
  if (!(await $.fs.exists(file))) {
    return []
  }
  try {
    const queues = JSON.parse(await $.fs.read(file)) as Record<string, Entry[]>
    const names = await sessionNames($, `${home}/.claude/sessions`).catch(() => new Map<string, string>())
    const me = await $.session.id()

    return Object.entries(queues).map(([key, queue]) => ({
      key,
      queue: queue.map(({ sid, state, since, note }) => ({
        name: names.get(sid) ?? sid.slice(0, 8),
        isMe: sid === me,
        state,
        since: since * 1000,
        note,
      })),
    }))
  } catch {
    return null
  }
}
