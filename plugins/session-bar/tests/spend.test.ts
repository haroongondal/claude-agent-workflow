import { describe, expect, test } from 'claude-code/testing'

import {
  alertFor,
  DEFAULT_SETTINGS,
  MINUTE_MS,
  perMinute,
  pruneSamples,
  readWindow,
  recordSample,
  settingsFrom,
} from '../hooks/spend'

const FIVE_MIN = 5 * MINUTE_MS

describe('window math', () => {
  test('spend is the latest total less the newest total at or before the window start', async () => {
    const samples = [
      { at: 0, usd: 1 },
      { at: 2 * MINUTE_MS, usd: 2 },
      { at: 4 * MINUTE_MS, usd: 3.5 },
      { at: 8 * MINUTE_MS, usd: 6 },
    ]
    expect(readWindow(samples, 8 * MINUTE_MS, FIVE_MIN).usd).toBe(4)
    expect(readWindow(samples, 9 * MINUTE_MS, FIVE_MIN).usd).toBe(2.5)
  })

  test('a session younger than the window counts from its first sample', async () => {
    const samples = [
      { at: 0, usd: 0.5 },
      { at: 2 * MINUTE_MS, usd: 3 },
    ]
    expect(readWindow(samples, 2 * MINUTE_MS, FIVE_MIN)).toEqual({ usd: 2.5, minutes: 2 })
  })

  test('an idle stretch longer than the window reads as nothing spent', async () => {
    const samples = [
      { at: 0, usd: 0 },
      { at: MINUTE_MS, usd: 4 },
    ]
    expect(readWindow(samples, MINUTE_MS + FIVE_MIN, FIVE_MIN).usd).toBe(0)
    expect(readWindow([], 0, FIVE_MIN)).toEqual({ usd: 0, minutes: 0 })
  })

  test('the burn rate covers the observed span, at least a minute and at most the window', async () => {
    expect(perMinute(readWindow([{ at: 0, usd: 0 }, { at: 10_000, usd: 3 }], 10_000, FIVE_MIN))).toBe(3)
    expect(perMinute(readWindow([{ at: 0, usd: 0 }, { at: 1, usd: 5 }], 20 * MINUTE_MS, FIVE_MIN))).toBe(0)
    expect(perMinute(readWindow([{ at: 0, usd: 0 }, { at: 9 * MINUTE_MS, usd: 5 }], 9 * MINUTE_MS, FIVE_MIN))).toBe(1)
  })

  test('pruning drops samples older than twice the window but keeps one anchor', async () => {
    const samples = [0, 1, 2, 3, 9, 12].map(minute => ({ at: minute * MINUTE_MS, usd: minute }))
    expect(pruneSamples(samples, 12 * MINUTE_MS, FIVE_MIN).map(s => s.usd)).toEqual([2, 3, 9, 12])
    expect(pruneSamples(samples, 60 * MINUTE_MS, FIVE_MIN).map(s => s.usd)).toEqual([12])
    expect(pruneSamples(samples, 5 * MINUTE_MS, FIVE_MIN)).toBe(samples)
  })

  test('recording skips an unchanged total and starts over when the total falls', async () => {
    const samples = [{ at: 0, usd: 1 }]
    expect(recordSample(samples, { at: 1000, usd: 1 }, FIVE_MIN)).toBe(samples)
    expect(recordSample(samples, { at: 1000, usd: 2 }, FIVE_MIN)).toEqual([...samples, { at: 1000, usd: 2 }])
    expect(recordSample(samples, { at: 1000, usd: 0.2 }, FIVE_MIN)).toEqual([{ at: 1000, usd: 0.2 }])
  })

  test('the limit compares the cents shown', async () => {
    expect(alertFor({ usd: 2.004, minutes: 5 }, DEFAULT_SETTINGS)).toBeNull()
    expect(alertFor({ usd: 3.4, minutes: 2 }, DEFAULT_SETTINGS)).toEqual({ windowUsd: 3.4, perMinuteUsd: 1.7 })
  })

  test('options fall back to the defaults when missing or not positive', async () => {
    expect(settingsFrom({})).toEqual({ thresholdUsd: 2, windowMinutes: 5 })
    expect(settingsFrom({ thresholdUsd: 0, windowMinutes: 'ten' })).toEqual({ thresholdUsd: 2, windowMinutes: 5 })
    expect(settingsFrom({ thresholdUsd: 7.5, windowMinutes: 15 })).toEqual({ thresholdUsd: 7.5, windowMinutes: 15 })
  })
})
