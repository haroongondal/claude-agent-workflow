export type Used = {
  live: number
  dropped: number
  compactions: number
  limit: number | null
  handoffAt: number
}

export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number }

export type Task = {
  model: string
  tokens: Tokens
  turns: number
  busyMs: number
  cost: number
  billed: number
  turnCosts: number[]
}

export type CostSample = { at: number; usd: number }

export type CostAlert = { windowUsd: number; perMinuteUsd: number }

export type Menu = { isOpen: boolean; level: string | null }

declare module 'claude-code' {
  interface PluginState {
    'session-bar': { used: Used; task: Task; samples: CostSample[]; alert: CostAlert | null; menu: Menu; agentsAsked: number }
  }
}
