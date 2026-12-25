import type { Used } from '../types'

const ALERT_AT = 0.85

export const EMPTY: Used = { live: 0, dropped: 0, compactions: 0, limit: null, handoffAt: 0 }

export function total(used: Used): number {
  return used.dropped + used.live
}

// postTokens counts the kept messages alone while preTokens counts the whole prompt,
// so the system prompt and tools (`overhead`) come off each drop.
export function pastDrops(boundaryLines: string, overhead: number): Pick<Used, 'dropped' | 'compactions'> {
  const drops = boundaryLines.split('\n').flatMap(line => {
    try {
      const { subtype, compactMetadata } = JSON.parse(line)
      return subtype === 'compact_boundary'
        ? [Math.max(0, compactMetadata.preTokens - (compactMetadata.postTokens ?? 0) - overhead)]
        : []
    } catch {
      return []
    }
  })

  return { dropped: drops.reduce((sum, n) => sum + n, 0), compactions: drops.length }
}

export function isDue(used: Used): boolean {
  return used.limit !== null && total(used) - used.handoffAt >= used.limit * ALERT_AT
}

export function short(n: number): string {
  if (n < 1000) {
    return String(n)
  }

  return n >= 999_500 ? `${(n / 1_000_000).toFixed(2)}M` : `${Math.round(n / 1000)}K`
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export function inUse(used: Used): string {
  return used.limit === null
    ? `${short(used.live)} in use`
    : `${short(used.live)} of ${short(used.limit)} in use (${Math.round((used.live / used.limit) * 100)}%)`
}

export function history(used: Used): string {
  return used.compactions === 0
    ? ''
    : `${short(total(used))} total, ${short(used.dropped)} dropped by ${plural(used.compactions, 'compaction')}`
}

export function handoffPrompt(used: Used, transcriptPath: string): string {
  const recover =
    used.compactions > 0 && transcriptPath !== ''
      ? ` This chat was compacted ${used.compactions} time(s), so where your summary is thin, search the full transcript at ${transcriptPath} instead of guessing.`
      : ''

  return (
    'The user pressed "Write handoff": hand this work off to a new chat now. Start nothing new and bring the current step to a safe stop. ' +
    'Follow the handoff rule in CLAUDE.md if there is one. Otherwise create or update docs/handoffs/<task>.md in the project with: resume prompt, ' +
    'goal and fixed constraints, decisions and why, facts already verified, file map, session log, current state and the exact next step.' +
    recover +
    ' Finish by printing the resume prompt in a fenced block to paste into the new chat, then end the turn.'
  )
}
