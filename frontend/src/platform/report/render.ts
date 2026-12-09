/** Render a report: the agent's markdown, with its chart/table/command blocks
 *  drawn from the frozen comparison.
 *
 *  One function for two homes — the platform's report page and the
 *  self-contained HTML export — so a published report looks exactly like the
 *  one reviewed on the platform. The block vocabulary is the backend's
 *  (app/agent/blocks.py): `chart` summary|sweep|agentic|bfcl, `table`
 *  setup|slo|summary|quality|diff|scenarios|bfcl, `command` baseline|<attempt>.
 *
 *  Safety: the markdown comes from an LLM. markdown-it runs with raw HTML off,
 *  every table cell is escaped, and link/image URLs are filtered, so nothing
 *  the agent writes becomes markup of its own.
 */

import hljs from 'highlight.js/lib/core'
import json from 'highlight.js/lib/languages/json'
import python from 'highlight.js/lib/languages/python'
import yaml from 'highlight.js/lib/languages/yaml'
import MarkdownIt from 'markdown-it'
import {
  agenticChart, bfclChart, chartHeight, mountChart, PERCENTILES, sloPercentile, summaryChart,
  sweepLatencyChart, sweepThroughputChart, type Percentile,
} from './charts'
import {
  hardwareText, labelsFor, scenarioName, scenarioOf, type Comparison, type ScenarioLabels,
} from './data'
import css from './report.css?inline'
import { tr, type Lang } from './strings'
import { highlightShell } from './shell'
import {
  bfclTable, diffTable, esc, qualityTable, scenariosTable, setupTable, sloTable, summaryTable,
} from './tables'

// On first use, not on import, for the same reason as the charts' (charts.ts).
let highlighting = false
function registerLanguages() {
  if (highlighting) return
  hljs.registerLanguage('json', json)
  hljs.registerLanguage('python', python)
  hljs.registerLanguage('yaml', yaml)
  highlighting = true
}
const SHELL = new Set(['bash', 'shell', 'sh'])

export interface ReportInput {
  markdown: string
  comparison: Comparison
  lang: Lang
  labels?: string[]
  /** What this report calls its scenarios, per scenario key. */
  scenarioLabels?: ScenarioLabels
  /** An asset name (a legacy report's PNG) to a URL the page can load. */
  resolveAsset?: (name: string) => string
}

const BLOCK_KINDS = new Set(['chart', 'table', 'command'])
const BFCL_SCAN_CAPTION = /^(?:全部并发点明细（[0-9]+）|All concurrency points \([0-9]+\))$/
const SIGNED_NUMBER = String.raw`[+−-]?\d+(?:\.\d+)?`
const POINT_CHANGE = new RegExp(
  String.raw`^(\*\*|\\\*\\\*)(${SIGNED_NUMBER}[ \t]*(?:个百分点|percentage points?)(?:[ \t]*(?:（${SIGNED_NUMBER}%）|\(${SIGNED_NUMBER}%\)))?)\1(?!\*)`,
)

function injectStyle(doc: Document) {
  if (doc.getElementById('autotune-report-style')) return
  const style = doc.createElement('style')
  style.id = 'autotune-report-style'
  style.textContent = css
  doc.head.appendChild(style)
}

function parseParams(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of body.split('\n')) {
    const m = /^\s*([A-Za-z_]+)\s*:\s*(.*?)\s*$/.exec(line)
    if (m) out[m[1].toLowerCase()] = m[2]
  }
  return out
}

function markdownIt(resolveAsset: (name: string) => string): MarkdownIt {
  registerLanguages()
  const md = new MarkdownIt({ html: false, linkify: true, typographer: false })
  md.inline.ruler.before('escape', 'report_point_change', (state, silent) => {
    // A leading sign next to CJK prose can prevent Markdown emphasis. Saved
    // reports can also contain escaped delimiters around the same change.
    const marker = state.src[state.pos]
    if (marker !== '*' && marker !== '\\') return false
    const previous = state.src[state.pos - 1]
    if (previous === '*' || previous === '\\') return false
    const match = POINT_CHANGE.exec(state.src.slice(state.pos, state.posMax))
    if (!match) return false
    if (!silent) {
      state.push('strong_open', 'strong', 1)
      state.push('text', '', 0).content = match[2]
      state.push('strong_close', 'strong', -1)
    }
    state.pos += match[0].length
    return true
  })
  md.core.ruler.after('inline', 'bfcl_scan_details', ({ tokens, Token }) => {
    // Saved reports use either a fourth-level heading or a standalone link.
    for (let i = 0; i + 3 < tokens.length; i++) {
      const [open, caption, close, table] = tokens.slice(i, i + 4)
      if (caption.type !== 'inline' || table.type !== 'table_open') continue
      const heading = open.type === 'heading_open' && open.tag === 'h4'
        && BFCL_SCAN_CAPTION.test(caption.content)
      const children = caption.children ?? []
      const link = children[0]
      const legacyLink = open.type === 'paragraph_open' && link?.type === 'link_open'
        && link.attrGet('href') === '#bfcl-scan-details'
        && children.findIndex(token => token.type === 'link_close') === children.length - 1
      if (!heading && !legacyLink) continue

      const tableEnd = tokens.findIndex((token, index) => index > i + 3 && token.type === 'table_close')
      const details = new Token('details_open', 'details', 1)
      const detailsClose = new Token('details_close', 'details', -1)
      details.block = detailsClose.block = true
      details.attrSet('class', 'ar-scan-details')
      open.tag = close.tag = 'summary'
      if (legacyLink) caption.children = children.slice(1, -1)
      tokens.splice(tableEnd + 1, 0, detailsClose)
      tokens.splice(i, 0, details)
      i = tableEnd + 1
    }
  })
  md.renderer.rules.table_open = () => '<div class="ar-table-wrap"><table>\n'
  md.renderer.rules.table_close = () => '</table></div>\n'
  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx]
    const info = token.info.trim().split(/\s+/)[0] ?? ''
    if (BLOCK_KINDS.has(info)) {
      const params = esc(JSON.stringify(parseParams(token.content)))
      return `<div class="ar-block" data-kind="${info}" data-params="${params}"></div>\n`
    }
    const lang = SHELL.has(info) || hljs.getLanguage(info) ? info : ''
    const code = SHELL.has(lang)
      ? highlightShell(token.content)
      : lang
        ? hljs.highlight(token.content, { language: lang, ignoreIllegals: true }).value
        : esc(token.content)
    return codeBlock(code, token.content, lang)
  }
  const defaultImage = md.renderer.rules.image!
  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx]
    const src = token.attrGet('src') ?? ''
    if (/^[\w.-]+$/.test(src)) token.attrSet('src', resolveAsset(src))
    token.attrSet('loading', 'lazy')
    return defaultImage(tokens, idx, options, env, self)
  }
  md.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
    const token = tokens[idx]
    if (!(token.attrGet('href') ?? '').startsWith('#')) {
      token.attrSet('target', '_blank')
      token.attrSet('rel', 'noopener')
    }
    return self.renderToken(tokens, idx, options)
  }
  // Blob and data URLs are how a report's own assets arrive (page / export).
  const validate = md.validateLink.bind(md)
  md.validateLink = (url: string) => /^(blob:|data:image\/)/i.test(url) || validate(url)
  return md
}

/** A figure's or table's caption: the numbered title in bold, then how to
 *  read it. Platform text, so it reads the same in every report. */
function caption(title: string, reading = ''): string {
  return `<p class="ar-caption"><b>${esc(title)}</b>${reading ? ` ${esc(reading)}` : ''}</p>`
}

/** p50 | p90 | p99 buttons over a latency figure. */
function percentileSwitch(label: string, initial: Percentile, pick: (p: Percentile) => void): HTMLElement {
  const bar = document.createElement('div')
  bar.className = 'ar-switch'
  bar.setAttribute('role', 'group')
  bar.setAttribute('aria-label', label)
  for (const p of PERCENTILES) {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = p
    b.setAttribute('aria-pressed', String(p === initial))
    b.addEventListener('click', () => {
      bar.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
      pick(p)
    })
    bar.append(b)
  }
  return bar
}

function codeBlock(highlighted: string, raw: string, lang: string): string {
  return `<div class="ar-code"><div class="ar-code-bar"><span>${esc(lang)}</span>`
    + `<button type="button" class="ar-copy" data-copy="${esc(raw.replace(/\n$/, ''))}">copy</button></div>`
    + `<pre><code class="hljs">${highlighted}</code></pre></div>`
}

async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    return
  } catch {
    /* file:// pages and older browsers: fall back */
  }
  const area = document.createElement('textarea')
  area.value = text
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  document.execCommand('copy')
  area.remove()
}

/** Render into `root`; returns a disposer (charts, observers, listeners). */
export function renderReport(root: HTMLElement, input: ReportInput): () => void {
  injectStyle(root.ownerDocument)
  const lang = input.lang
  const doc = input.comparison
  const labels = labelsFor(doc, lang, input.labels ?? [])
  const names = input.scenarioLabels ?? {}
  const md = markdownIt(input.resolveAsset ?? ((name) => name))
  root.innerHTML = `<article class="ar" lang="${lang === 'zh' ? 'zh-CN' : 'en'}">${md.render(input.markdown)}</article>`
  const scenarios = doc.baseline.results?.scenarios ?? []
  const bfclOnly = scenarios.length > 0 && scenarios.every((s) => s.kind === 'bfcl')

  const disposers: (() => void)[] = []
  // Figures and results tables are numbered in document order, by the platform.
  let figures = 0
  let tables = 0
  const nameOf = (key: string) => {
    const s = scenarioOf(doc.baseline, key)
    return s ? scenarioName(s, lang, names) : key
  }
  root.querySelectorAll<HTMLElement>('.ar-block').forEach((el) => {
    const kind = el.dataset.kind ?? ''
    const params: Record<string, string> = JSON.parse(el.dataset.params ?? '{}')
    const fail = (why: string) => {
      el.className = 'ar-block ar-error'
      el.textContent = tr(lang, 'unknownBlock', { why })
    }
    try {
      if (kind === 'table') {
        const renderers = {
          setup: () => setupTable(doc, lang, labels),
          slo: () => sloTable(doc, lang),
          summary: () => summaryTable(doc, lang, labels, names),
          quality: () => qualityTable(doc, lang, labels),
          bfcl: () => bfclTable(doc, lang, labels, names),
          diff: () => diffTable(doc, lang, labels, Number(params.attempt ?? 1)),
          scenarios: () => scenariosTable(doc, lang, names),
        }
        if (!Object.hasOwn(renderers, params.type)) return fail(`table type ${params.type}`)
        const html = renderers[params.type as keyof typeof renderers]()
        const title = html && params.type === 'summary' ? (bfclOnly ? 'tabBfcl' : 'tabSummary')
          : html && params.type === 'bfcl' ? 'tabBfcl'
          : html && params.type === 'quality' ? 'tabQuality' : null
        el.innerHTML = title ? caption(tr(lang, title, { n: ++tables })) + html : html
      } else if (kind === 'chart') {
        const type = params.type
        const figure = (build: (w: number) => ReturnType<typeof summaryChart>, chartType = type) => {
          const div = el.ownerDocument.createElement('div')
          div.className = 'ar-chart'
          el.append(div)
          const chart = mountChart(div, build, (w) => chartHeight(chartType, w))
          disposers.push(chart.dispose)
          return { div, chart }
        }
        const captionAfter = (title: string, reading: string) =>
          el.insertAdjacentHTML('beforeend', caption(title, reading))
        if (type === 'bfcl' || (type === 'summary' && bfclOnly)) {
          const key = type === 'bfcl' ? params.scenario : scenarios[0].key
          figure((w) => bfclChart(doc, lang, labels, key, w), 'bfcl')
          captionAfter(tr(lang, 'figBfcl', { n: ++figures, name: nameOf(key) }), tr(lang, 'bfclNote'))
        } else if (type === 'summary') {
          figure(() => summaryChart(doc, lang, labels, names))
          captionAfter(tr(lang, 'figSummary', { n: ++figures, hw: hardwareText(doc) }),
            tr(lang, 'figSummaryRead'))
        } else if (type === 'agentic') {
          figure((w) => agenticChart(doc, lang, labels, params.scenario, w, names))
          captionAfter(tr(lang, 'figAgentic', { n: ++figures, name: nameOf(params.scenario) }),
            tr(lang, 'figAgenticRead'))
        } else if (type === 'sweep') {
          // two figures: throughput, then latency at one percentile with a switch
          figure((w) => sweepThroughputChart(doc, lang, labels, params.scenario, w, names))
          let pct: Percentile = sloPercentile(doc)
          const { div, chart } = figure((w) =>
            sweepLatencyChart(doc, lang, labels, params.scenario, w, pct, names))
          div.append(percentileSwitch(tr(lang, 'percentile'), pct, (next) => {
            pct = next
            chart.update()
          }))
          captionAfter(tr(lang, 'figSweep', { n: ++figures, name: nameOf(params.scenario) }),
            tr(lang, 'figSweepRead'))
        } else {
          return fail(`chart type ${type}`)
        }
      } else if (kind === 'command') {
        const config = params.config ?? ''
        const run = config === 'baseline'
          ? doc.baseline
          : doc.attempts.find((a) => String(a.position) === config)
        const command = run?.launch.rendered.serve_command
        if (!command) return fail(`no serving command for ${config}`)
        el.innerHTML = codeBlock(highlightShell(command), command, 'bash')
      }
    } catch (err) {
      fail(String(err))
    }
  })

  const onClick = async (event: Event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('.ar-copy')
    if (!button) return
    await copy(button.dataset.copy ?? '')
    button.textContent = tr(lang, 'copied')
    setTimeout(() => { button.textContent = tr(lang, 'copy') }, 1500)
  }
  root.querySelectorAll<HTMLButtonElement>('.ar-copy').forEach((b) => { b.textContent = tr(lang, 'copy') })
  root.addEventListener('click', onClick)
  disposers.push(() => root.removeEventListener('click', onClick))
  return () => disposers.forEach((d) => d())
}
