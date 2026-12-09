import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as bfcl from '../src/features/hub/utils/bfcl.ts'
const { scanConcurrencies, bfclLevels } = bfcl

test('BFCL previews match upstream sampling version 1 including half ties', () => {
  assert.deepEqual(scanConcurrencies(1, 8, 5), [1, 3, 5, 6, 8])
  assert.deepEqual(scanConcurrencies(4, 18, 5), [4, 8, 11, 15, 18])
  assert.deepEqual(scanConcurrencies(1, 4, 3), [1, 3, 4])
  for (const args of [[0, 8, 5], [1, 129, 5], [1, 3, 5], [8, 4, 2], [1, 128, 17], [1, 8, 1], [1.5, 8, 5]])
    assert.deepEqual(scanConcurrencies(...args), [])
})

test('BFCL retains failed points and errors without reading other module instances', () => {
  assert.deepEqual(bfclLevels({
    'bfcl_v4.c8.valid': 0, 'bfcl_v4.c8.error': 'timeout',
    'bfcl_v4.c1.total_tpm': 400, 'bfcl_v4.c1.accuracy': 0.9,
    'bfcl_v4#2.c4.total_tpm': 999, 'perf_guidellm_sweep.c1.output_tps_mean': 12,
  }, 'bfcl_v4'), [
    { concurrency: 1, metrics: { total_tpm: 400, accuracy: 0.9 }, error: '' },
    { concurrency: 8, metrics: { valid: 0 }, error: 'timeout' },
  ])
})

test('BFCL measurement detail derives TTFT from the frozen redline', () => {
  assert.equal(bfcl.bfclTtftStatistic([
    { metric: 'ttft_p90_ms', role: 'display', max: 500 },
    { metric: 'ttft_p99_ms', role: 'redline', max: 1000 },
  ]), 'p99')
  assert.equal(bfcl.bfclTtftStatistic([
    { metric: 'ttft_mean_ms', role: 'redline', max: 600 },
  ]), 'mean')
  assert.equal(bfcl.bfclTtftStatistic([
    { metric: 'ttft_p90_ms', role: 'display', max: 500 },
  ]), undefined)
})

test('BFCL board only labels TTFT with the track statistic on the current API shape', () => {
  assert.equal(bfcl.boardTtftStatistic({ kind: 'bfcl', uptime: null }, 'p99'), 'p99')
  assert.equal(bfcl.boardTtftStatistic({ kind: 'bfcl' }, 'p99'), undefined)
  assert.equal(bfcl.boardTtftStatistic({ kind: 'sweep' }, 'p99'), 'p99')
})
