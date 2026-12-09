/** Display labels only: API identifiers and raw metric keys remain unchanged. */
const statuses: Record<string, [string, string]> = {
  open: ['开放中', 'Open'], draft: ['准备中', 'Draft'], retired: ['已退役', 'Retired'],
  queued: ['排队中', 'Queued'], running: ['运行中', 'Running'], measured: ['已测量', 'Measured'],
  failed: ['失败', 'Failed'], aborted: ['已取消', 'Cancelled'], passed: ['通过', 'Passed'],
  not_passed: ['未通过', 'Not passed'], pending: ['等待中', 'Pending'], succeeded: ['已完成', 'Completed'],
  completed: ['已完成', 'Completed'], cancelled: ['已取消', 'Cancelled'],
}
export function statusLabel(status: string, locale: string): string {
  return statuses[status]?.[locale === 'zh' ? 0 : 1] ?? status
}
const metrics: Record<string, [string, string]> = {
  total_tpm: ['总吞吐量（TPM）', 'Total throughput (TPM)'],
  accuracy: ['准确率', 'Accuracy'],
  passed_cases_per_hour: ['每小时通过用例数', 'Passed cases/hour'],
  total_tpm_card_norm: ['总吞吐量（TPM@8）', 'Total throughput (TPM@8)'],
  output_tpm_card_norm: ['输出吞吐量（TPM@8）', 'Output throughput (TPM@8)'],
  ttft_ms: ['首 token 延迟（ms）', 'Time to first token (ms)'],
  request_output_tps: ['单请求输出速度（tok/s）', 'Per-request output (tok/s)'],
  uptime: ['可用率', 'Uptime'],
  score: ['评测分数', 'Benchmark score'], score_total: ['评测总分', 'Total score'],
}
const compactMetrics: Record<string, [string, string]> = {
  total_tpm: ['总 TPM', 'Total TPM'],
  accuracy: ['准确率', 'Accuracy'],
  passed_cases_per_hour: ['通过用例/小时', 'Passed cases/hour'],
  total_tpm_card_norm: ['总 TPM@8', 'Total TPM@8'],
  output_tpm_card_norm: ['输出 TPM@8', 'Output TPM@8'],
  ttft_ms: ['TTFT（ms）', 'TTFT (ms)'],
  request_output_tps: ['单请求 tok/s', 'Output tok/s/request'],
  uptime: metrics.uptime,
  score: ['分数', 'Score'], score_total: ['总分', 'Total score'],
}
export function metricLabel(key: string, locale: string, compact = false): string {
  const labels = compact ? compactMetrics : metrics
  const metric = key.split('.').at(-1) ?? ''
  const ttft = /^ttft_(mean|p50|p90|p99)_ms$/.exec(metric)
  if (ttft) return locale === 'zh' ? `TTFT ${ttft[1]}（ms）` : `TTFT ${ttft[1]} (ms)`
  const language = locale === 'zh' ? 0 : 1
  return labels[metric]?.[language] ?? (key || labels.score[language])
}
