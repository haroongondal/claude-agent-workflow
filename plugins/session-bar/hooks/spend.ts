import type { PluginOptions } from 'claude-code'

import type { CostAlert, CostSample } from '../types'

export type Settings = { thresholdUsd: number; windowMinutes: number }
export type WindowReading = { usd: number; minutes: number }

export const MINUTE_MS = 60_000

export const DEFAULT_SETTINGS: Settings = { thresholdUsd: 2, windowMinutes: 5 }

export function settingsFrom(options: PluginOptions): Settings {
  return {
    thresholdUsd: positiveOr(options.thresholdUsd, DEFAULT_SETTINGS.thresholdUsd),
    windowMinutes: positiveOr(options.windowMinutes, DEFAULT_SETTINGS.windowMinutes),
  }
}

function positiveOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

export function windowMs(settings: Settings): number {
  return settings.windowMinutes * MINUTE_MS
}

export function cents(usd: number): number {
  return Math.round(usd * 100) / 100
}

export function pruneSamples(samples: CostSample[], now: number, spanMs: number): CostSample[] {
  const horizon = now - 2 * spanMs
  const firstRecent = samples.findIndex(sample => sample.at > horizon)
  const keepFrom = firstRecent === -1 ? samples.length - 1 : firstRecent - 1

  return keepFrom > 0 ? samples.slice(keepFrom) : samples
}

export function recordSample(samples: CostSample[], sample: CostSample, spanMs: number): CostSample[] {
  const latest = samples.at(-1)
  // The ledger only grows within a session, so a smaller total means it started over.
  if (latest !== undefined && sample.usd < latest.usd) {
    return [sample]
  }
  const grown = latest !== undefined && sample.usd === latest.usd ? samples : [...samples, sample]

  return pruneSamples(grown, sample.at, spanMs)
}

export function readWindow(samples: CostSample[], now: number, spanMs: number): WindowReading {
  const latest = samples.at(-1)
  const anchor = samples.findLast(sample => sample.at <= now - spanMs) ?? samples[0]
  if (latest === undefined || anchor === undefined) {
    return { usd: 0, minutes: 0 }
  }
  const coveredMs = Math.min(Math.max(now - anchor.at, MINUTE_MS), spanMs)

  return { usd: Math.max(0, latest.usd - anchor.usd), minutes: coveredMs / MINUTE_MS }
}

export function isOverLimit(reading: WindowReading, settings: Settings): boolean {
  return cents(reading.usd) > settings.thresholdUsd
}

export function perMinute(reading: WindowReading): number {
  return reading.minutes > 0 ? reading.usd / reading.minutes : 0
}

export function alertFor(reading: WindowReading, settings: Settings): CostAlert | null {
  if (!isOverLimit(reading, settings)) {
    return null
  }

  return { windowUsd: cents(reading.usd), perMinuteUsd: cents(perMinute(reading)) }
}

export function sameAlert(a: CostAlert | null, b: CostAlert | null): boolean {
  if (a === null || b === null) {
    return a === b
  }

  return a.windowUsd === b.windowUsd && a.perMinuteUsd === b.perMinuteUsd
}

export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) {
    return '<$0.01'
  }

  return `$${usd >= 100 ? usd.toFixed(0) : usd.toFixed(2)}`
}

export function formatWindow(minutes: number): string {
  return `${Number(minutes.toFixed(2))} min`
}

export function warning(alert: CostAlert, settings: Settings): string {
  const window = formatWindow(settings.windowMinutes)

  return `⚠ ${formatUsd(alert.windowUsd)} in ${window} (limit ${formatUsd(settings.thresholdUsd)}), ${formatUsd(alert.perMinuteUsd)}/min`
}
