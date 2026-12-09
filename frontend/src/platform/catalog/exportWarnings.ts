/** Keep the server's warning visible and explain the action before publishing. */
export function exportWarningAdvice(warning: string, text: (zh: string, en: string) => string) {
  if (/the same as the published .+ but for /i.test(warning)) {
    return text('建议部署该已发布配置，并通过 override 应用差异，避免发布重复 variant。',
      'Deploy the published variant with an override for these differences instead of publishing a new variant.')
  }
  if (/no tuning result names it/i.test(warning)) {
    return text('请检查该 variant 的 tuning 记录及对应报告；新默认配置必须有 tuning 记录和报告。',
      'Check the variant’s tuning entry and matching report. A new default requires both.')
  }
  return ''
}
