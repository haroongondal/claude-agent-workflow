import type { EngineInterface } from 'claude-code'

const ENDED = ['completed', 'failed', 'killed']

// How many agents the agents-panel mod counts as active; undefined where that mod is off.
export async function activeAgents($: EngineInterface): Promise<number | undefined> {
  const { value } = await $.state.get({ plugin: 'agents-panel', key: 'board' } as never)
  const agents = (value as { agents?: { status: string }[] } | undefined)?.agents

  return agents?.filter(({ status }) => !ENDED.includes(status)).length
}
