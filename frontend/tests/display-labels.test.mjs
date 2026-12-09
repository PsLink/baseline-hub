import { test } from 'node:test'
import assert from 'node:assert/strict'
import { statusLabel, metricLabel } from '../src/platform/i18n/display.ts'
test('display statuses localize without altering unknown technical identifiers', () => {
  assert.equal(statusLabel('queued', 'zh'), '排队中')
  assert.equal(statusLabel('open', 'en'), 'Open')
  assert.equal(statusLabel('future_status', 'zh'), 'future_status')
})
test('known metrics include units while unknown metric keys remain searchable', () => {
  assert.equal(metricLabel('perf.total_tpm_card_norm', 'zh'), '总吞吐量（TPM@8）')
  assert.equal(metricLabel('perf.ttft_ms', 'zh'), '首 token 延迟（ms）')
  assert.equal(metricLabel('quality.custom_score', 'zh'), 'quality.custom_score')
})

test('compact metric labels preserve metric identity, units and unknown keys', () => {
  assert.equal(metricLabel('perf.total_tpm_card_norm', 'zh', true), '总 TPM@8')
  assert.equal(metricLabel('perf.output_tpm_card_norm', 'en', true), 'Output TPM@8')
  assert.equal(metricLabel('perf.ttft_ms', 'en', true), 'TTFT (ms)')
  assert.equal(metricLabel('perf.request_output_tps', 'zh', true), '单请求 tok/s')
  assert.equal(metricLabel('quality.custom_score', 'zh', true), 'quality.custom_score')
  assert.equal(metricLabel('', 'en', true), 'Score')
  assert.equal(metricLabel('perf.total_tpm_card_norm', 'en'), 'Total throughput (TPM@8)')
})

test('BFCL throughput labels preserve total TPM without GPU normalization', () => {
  assert.equal(metricLabel('bfcl_v4.total_tpm', 'en'), 'Total throughput (TPM)')
  assert.equal(metricLabel('bfcl_v4.total_tpm', 'zh', true), '总 TPM')
  assert.equal(metricLabel('bfcl_v4.accuracy', 'zh'), '准确率')
})

test('BFCL SLO labels preserve the TTFT statistic and uptime identity', () => {
  assert.equal(metricLabel('bfcl_v4.ttft_p99_ms', 'en'), 'TTFT p99 (ms)')
  assert.equal(metricLabel('ttft_mean_ms', 'zh'), 'TTFT mean（ms）')
  assert.equal(metricLabel('bfcl_v4.uptime', 'zh'), '可用率')
})
