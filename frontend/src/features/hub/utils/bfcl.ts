import type { BFCLLevel, TrackScenario } from '../types.ts'

/** Use the saved benchmark's TTFT ceiling when viewing an older measurement. */
export function bfclTtftStatistic(bounds: { metric: string; role: string; max: number | null }[]): string | undefined {
  const ceiling = bounds.find(bound => bound.role === 'redline' && bound.max != null
    && /^ttft_(mean|p50|p90|p99)_ms$/.test(bound.metric))
  return ceiling?.metric.split('_')[1]
}

export function boardTtftStatistic(scenario: Pick<TrackScenario, 'kind' | 'uptime'> | null, trackStatistic: string) {
  // Older BFCL payloads omit uptime and may report p90 regardless of the track statistic.
  if (scenario?.kind === 'bfcl' && !Object.hasOwn(scenario, 'uptime')) return undefined
  return trackStatistic
}

/** Endpoint-inclusive linear sampling, round-half-up (sampling version 1). */
export function scanConcurrencies(min: number, max: number, points: number): number[] {
  if (![min, max, points].every(Number.isInteger) || min < 1 || max > 128
    || points < 2 || points > 16 || max - min + 1 < points) return []
  const n = points - 1
  return Array.from({ length: points }, (_, i) => min + Math.floor((2 * i * (max - min) + n) / (2 * n)))
}

export function bfclLevels(metrics: Record<string, unknown>, key: string): BFCLLevel[] {
  const levels = new Map<number, BFCLLevel>()
  for (const [name, value] of Object.entries(metrics)) {
    if (!name.startsWith(`${key}.`)) continue
    const match = /^c(\d+)\.(.+)$/.exec(name.slice(key.length + 1))
    if (!match) continue
    const c = Number(match[1])
    if (!levels.has(c)) levels.set(c, { concurrency: c, metrics: {}, error: '' })
    const level = levels.get(c)!
    if (match[2] === 'error') level.error = String(value ?? '')
    else if (value == null || ['number', 'string', 'boolean'].includes(typeof value))
      level.metrics[match[2]] = value as number | string | boolean | null
  }
  return [...levels.values()].sort((a, b) => a.concurrency - b.concurrency)
}
