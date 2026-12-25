export type Edit = { by: string; at: number }

export type Work = {
  edits: Record<string, Edit[]>
  clashes: Record<string, Record<string, string>>
  locks: Record<string, string>
}

export type Agent = {
  id: string
  parentId: string | null
  name: string
  status: string
  startTime: number
  endTime: number | null
  tokens: number
  isListed: boolean
}

export type Holder = {
  name: string
  isMe: boolean
  state: 'hold' | 'lent' | 'borrow' | 'wait'
  since: number
  note: string
}

export type Claim = { key: string; queue: Holder[] }

export type Board = {
  now: number
  home: string
  agents: Agent[]
  claims: Claim[] | null
}

declare module 'claude-code' {
  interface PluginState {
    'agents-panel': { work: Work; board: Board; hasOpened: boolean; isWorking: boolean }
  }
}
