import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as vue from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'

const source = readFileSync(new URL('../src/platform/views/ReportView.vue', import.meta.url), 'utf8')
const { descriptor } = parse(source)
const script = compileScript(descriptor, { id: 'report-view-lifecycle-test' })
const code = ts.transpileModule(script.content, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText
const flush = () => new Promise(resolve => setImmediate(resolve))
const detail = (id, assets = []) => ({ data: { id, markdown: `report-${id}`, asset_names: assets } })

function mountReport(t, get) {
  const route = vue.reactive({ params: { id: '1' } })
  const rendered = [], revoked = [], created = [], disposed = []
  const modules = {
    vue,
    'vue-router': { useRoute: () => route, useRouter: () => ({}) },
    '../api/client': { api: { get } },
    '../composables/pageState': { rememberedPage: path => path },
    '../i18n': { useI18n: () => ({ t: key => key, locale: vue.ref('en') }) },
    '../report/render': { renderReport: (_root, { markdown }) => {
      rendered.push(markdown)
      return () => disposed.push(markdown)
    } },
    '../utils/time': {},
    '../utils/apiError': { apiErrorText: error => error.message },
    'element-plus': {},
  }
  const context = vm.createContext({
    exports: {}, require: name => modules[name], AbortController,
    URL: {
      createObjectURL: data => { created.push(data); return 'blob:' + data },
      revokeObjectURL: url => revoked.push(url),
    },
  })
  vm.runInContext(code, context)
  const renderer = vue.createRenderer({
    createComment: () => ({}), insert() {}, remove() {}, parentNode: () => null,
    nextSibling: () => null,
  })
  const app = renderer.createApp({ ...context.exports.default, render: () => null })
  app.mount({})
  const state = app._instance.setupState
  state.body = {}
  let mounted = true
  function unmount() {
    if (!mounted) return
    mounted = false
    app.unmount()
  }
  t.after(unmount)
  return { route, state, rendered, created, revoked, disposed, unmount }
}

test('a late attachment cannot replace the current report or retain its resources', async t => {
  let finish, oldSignal
  const view = mountReport(t, async (path, options) => {
    if (path.endsWith('/1')) return detail(1, ['chart.svg'])
    if (path.endsWith('/2')) return detail(2, ['chart.svg'])
    if (path.endsWith('/1/assets/chart.svg')) {
      oldSignal = options.signal
      return new Promise(resolve => { finish = resolve })
    }
    assert.match(path, /\/2\/assets\/chart\.svg$/)
    return { data: 'current-chart' }
  })
  await flush()
  assert.equal(typeof finish, 'function')
  view.route.params.id = '2'
  await flush()
  finish({ data: 'old-chart' })
  await flush()
  assert.equal(view.state.report.id, 2)
  assert.deepEqual(view.rendered, ['report-2'])
  assert.deepEqual(view.created, ['current-chart'])
  assert.equal(oldSignal?.aborted, true)
  view.unmount()
  assert.deepEqual(view.revoked, ['blob:current-chart'])
  assert.deepEqual(view.disposed, ['report-2'])
})

test('a late detail error cannot hide the current report', async t => {
  let fail
  const view = mountReport(t, async path => {
    if (path.endsWith('/1')) return new Promise((_, reject) => { fail = reject })
    return detail(2)
  })
  view.route.params.id = '2'
  await flush()
  fail(new Error('late failure'))
  await flush()
  assert.equal(view.state.loadError, '')
  assert.equal(view.state.report.id, 2)
  assert.deepEqual(view.rendered, ['report-2'])
})
