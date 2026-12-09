import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { init } from 'echarts'
import { createServer } from 'vite'

const vite = await createServer({
  configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, ws: false, watch: null },
})
after(() => vite.close())
const { renderReport } = await vite.ssrLoadModule('/src/platform/report/render.ts')
const charts = await vite.ssrLoadModule('/src/platform/report/charts.ts')
const tables = await vite.ssrLoadModule('/src/platform/report/tables.ts')

function render(markdown) {
  const root = {
    ownerDocument: { getElementById: () => ({}) },
    querySelectorAll: () => [],
    addEventListener() {},
  }
  renderReport(root, {
    markdown,
    comparison: { baseline: { run_id: 1 }, attempts: [] },
    lang: 'zh',
  })
  return root.innerHTML
}

const table = '| Concurrency | Accuracy |\n| --- | ---: |\n| 8 | 95% |'

test('report prose bolds compact Chinese accuracy changes, including escaped delimiters', () => {
  const prefix = 'BFCL V4 的准确率由基线 48.00% 变为优化配置 54.00%，变化为'
  const delta = '+6.00 个百分点（+12.5%）'
  for (const marker of ['**', String.raw`\*\*`]) {
    assert.ok(render(`${prefix}${marker}${delta}${marker}。`)
      .includes(`${prefix}<strong>${delta}</strong>。`))
  }
  assert.match(render('准确率下降**−6.00 个百分点（−12.5%）**。'),
    /<strong>−6\.00 个百分点（−12\.5%）<\/strong>/)
})

test('point-change handling preserves code and ordinary escaped asterisks', () => {
  const html = render('`**+6.00 个百分点（+12.5%）**`\n\n' + String.raw`\*\*literal\*\*`)
  assert.match(html, /<code>\*\*\+6\.00 个百分点（\+12\.5%）\*\*<\/code>/)
  assert.match(html, /<p>\*\*literal\*\*<\/p>/)
  assert.doesNotMatch(html, /<strong>/)
  assert.match(render('The accuracy changed by **+6.00 percentage points (+12.5%)**.'),
    /<strong>\+6\.00 percentage points \(\+12\.5%\)<\/strong>/)
})

test('the BFCL scan table is collapsed under its saved report caption in both languages', () => {
  for (const heading of ['全部并发点明细（1）', 'All concurrency points (1)']) {
    const html = render(`#### ${heading}\n\n${table}\n\n#### Overview\n\n${table}`)
    assert.ok(html.includes(`<details class="ar-scan-details">\n<summary>${heading}</summary>`))
    assert.match(html, /<summary>[^<]+<\/summary>\s*<div class="ar-table-wrap"><table>/)
    assert.match(html, /<\/table><\/div>\s*<\/details>\s*<h4>Overview<\/h4>/)
    assert.equal(html.match(/<details/g)?.length, 1)
  }
})

test('the scan caption requires an adjacent table and raw HTML stays escaped', () => {
  const html = render(`#### All concurrency points (1)\n\nText\n\n${table}\n\n<details open>Unsafe</details>`)
  assert.match(html, /<h4>All concurrency points \(1\)<\/h4>/)
  assert.match(html, /<div class="ar-table-wrap"><table>/)
  assert.match(html, /&lt;details open&gt;/)
  assert.doesNotMatch(html, /<details/)
})

test('legacy scan links fold the table, while links in prose still render normally', () => {
  const link = '[**Scan points**](#bfcl-scan-details)'
  const html = render(`${link}\n\n${table}\n\nSee ${link}\n\n${table}`)
  assert.match(html, /<details class="ar-scan-details">\s*<summary><strong>Scan points<\/strong><\/summary>/)
  assert.match(html, /<p>See <a href="#bfcl-scan-details">/)
  assert.equal(html.match(/<details/g)?.length, 1)
})

const bfcl = {
  key: 'bfcl_v4', kind: 'bfcl', label: 'BFCL long context',
  metrics: { accuracy: 0.9, passed_cases_per_hour: 42 },
  summary: { case_concurrency: 2, sweep_complete: false, sweep_points_completed: 1, sweep_points_planned: 2 },
  best_level: { case_concurrency: 2, total_tps_per_gpu: 100 },
  levels: [
    { concurrency: 2, metrics: { accuracy: 0.9, valid: 1, total_tpm: 48000 } },
    { concurrency: 4, metrics: { valid: 0 }, error: '<timeout>' },
  ],
}
const sweep = {
  key: 'sweep', kind: 'sweep', input_tokens: 1024, output_tokens: 128,
  best_level: { concurrency: 4, total_tps_per_gpu: 300 },
}
function comparison(scenarios) {
  return {
    benchmark: {
      platform: { slo: {} },
      modules: [{ key: bfcl.key, params: { task_set: 'bfcl-official', cases_per_category: 50 } }],
    },
    baseline: {
      run_id: 1, label: 'Baseline', launch: { cards: 8, config: { image: 'registry/model:sha-example' } },
      results: { status: 'measured', scenarios, headline: { quality: { 'bfcl_v4.accuracy': 0.9 } }, verdicts: [] },
    },
    attempts: [],
  }
}

test('mixed report summaries distinguish BFCL telemetry from SLO throughput', () => {
  const doc = comparison([bfcl, sweep])
  const labels = new Map()
  const names = { [bfcl.key]: { name: 'Tool use' } }
  assert.deepEqual(charts.summaryChart(doc, 'en', labels, names).xAxis.data, ['Input 1.0k / output 128'])
  const summary = tables.summaryTable(doc, 'en', labels, names)
  assert.match(summary, /Normalized throughput[\s\S]*<\/table>[\s\S]*Tool use/)
  assert.match(summary, /90\.00%/)
  assert.match(tables.scenariosTable(doc, 'en', names), /Tool use[\s\S]*bfcl-official/)
  assert.match(tables.qualityTable(doc, 'en', labels), /90\.00%/)
})

test('BFCL-only chart summaries use BFCL metrics for both scan and fixed runs', () => {
  const labels = new Map()
  const scan = charts.summaryChart(comparison([bfcl]), 'en', labels)
  assert.equal(scan.title.text, 'BFCL V4')
  assert.deepEqual(scan.series[0].data, [[2, 48000], [4, null]])
  assert.deepEqual(scan.series[1].data, [[2, 90], [4, null]])
  const fixed = charts.bfclChart(comparison([{ ...bfcl, levels: [] }]), 'en', labels, bfcl.key, 360)
  assert.deepEqual(fixed.series.map(series => series.data[0].value), [90, 42])
  assert.ok(fixed.grid[1].top > fixed.grid[0].top + fixed.grid[0].height)
  for (const [option, width] of [[scan, 800], [fixed, 360]]) {
    const chart = init(null, undefined, { renderer: 'svg', ssr: true, width, height: charts.chartHeight('bfcl', width) })
    try {
      chart.setOption(option)
      const svg = chart.renderToSVGString()
      assert.ok(svg.includes('BFCL V4'))
      assert.ok(svg.includes('Accuracy (%)'))
    } finally {
      chart.dispose()
    }
  }
})

test('native BFCL and setup table blocks render with report-specific markup', () => {
  const blocks = ['bfcl', 'setup'].map(type => ({ dataset: { kind: 'table', params: JSON.stringify({ type }) } }))
  const root = {
    ownerDocument: { getElementById: () => ({}) },
    querySelectorAll: selector => selector === '.ar-block' ? blocks : [],
    addEventListener() {},
  }
  renderReport(root, { markdown: '', comparison: comparison([bfcl]), lang: 'en' })
  assert.match(blocks[0].innerHTML, /90\.00%/)
  assert.match(blocks[0].innerHTML, /Failed: &lt;timeout&gt;/)
  assert.match(blocks[1].innerHTML, /class="ar-table ar-table-setup"/)
  assert.match(root.innerHTML, /<article class="ar" lang="en">/)
})
