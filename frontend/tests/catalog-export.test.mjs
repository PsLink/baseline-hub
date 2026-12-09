import { test } from 'node:test'
import assert from 'node:assert/strict'
import { effectScope, reactive, toRef } from 'vue'
import { useCatalogExport } from '../src/platform/catalog/useCatalogExport.ts'

const document = (overrides = {}) => ({
  valid: true, existing: false, name: 'demo', hf: 'Org/Model', hf_suggestion: 'Guess/Model',
  display_name: 'Demo', description: '', family: '', tags: [],
  files: [{ path: 'models/demo/base.yaml', kind: 'variant', text: 'reviewed' }],
  variants: [{ id: 'base', inputs: [] }], errors: [], warnings: [], details: [],
  ...overrides,
})
function setup(t, { track = false, get, post } = {}) {
  const calls = []
  const props = reactive({
    modelValue: false, trackSlug: track ? 'demo' : undefined,
    candidates: [{ run_id: 1, label: 'base' }, { run_id: 2, label: 'opt' }],
    initial: [{ run_id: 1, role: 'baseline' }, { run_id: 2, role: 'optimized' }],
  })
  const api = {
    async get(path) { calls.push({ path }); return get ? get(path) : { data: [] } },
    async post(path, body) {
      calls.push({ path, body })
      if (post) return post(path, body)
      return { data: path === '/catalog-export/preview' ? document()
        : { id: 8, status: 'done', report_ids: { zh: 9 } } }
    },
    async put() {},
  }
  const scope = effectScope()
  const flow = scope.run(() => useCatalogExport(props, {
    open: toRef(props, 'modelValue'), api, t: key => key, text: zh => zh,
    errorText: error => error.message,
    wait: async () => {},
  }))
  t.after(() => scope.stop())
  const settle = () => new Promise(resolve => setImmediate(resolve))
  async function open() { props.modelValue = true; await settle() }
  return { flow, props, calls, api, scope, open, settle }
}

test('a sole owned run defaults to optimized while any board entry can be baseline', async t => {
  const { flow, props, open } = setup(t, { track: true })
  props.candidates = [
    { run_id: 1, label: 'mine', canOptimize: true },
    { run_id: 2, label: 'other', canOptimize: false },
    { run_id: 3, label: 'another baseline', canOptimize: false },
  ]
  await open()
  assert.equal(flow.optimizedRun.value, 1)
  assert.equal(flow.baselineRun.value, 2)
  assert.equal(flow.ready.value, true)
  assert.deepEqual(flow.baselineCandidates.value.map(row => row.run_id), [2, 3])
  assert.deepEqual(flow.optimizedCandidates.value.map(row => row.run_id), [1])
  flow.baselineRun.value = 3
  flow.changePair()
  assert.deepEqual(flow.body().variants.map(row => [row.run_id, row.role]), [
    [3, 'baseline'], [1, 'optimized'],
  ])
})

test('a fixed shared baseline leaves only owned runs available as optimized', async t => {
  const { flow, props, open } = setup(t, { track: true })
  props.fixedBaselineRunId = 1
  props.candidates = [
    { run_id: 1, label: 'reference', canOptimize: false },
    { run_id: 2, label: 'mine', canOptimize: true },
    { run_id: 3, label: 'other', canOptimize: false },
  ]
  props.initial = [{ run_id: 3, role: 'optimized' }]
  await open()
  assert.equal(flow.baselineRun.value, 1)
  assert.equal(flow.optimizedRun.value, 2)
  assert.deepEqual(flow.optimizedCandidates.value.map(row => row.run_id), [2])
})

test('refresh removes optimized selections that are no longer owned', async t => {
  const { flow, props, open } = setup(t, { track: true })
  await open()
  props.candidates = [
    { run_id: 1, label: 'baseline', canOptimize: false },
    { run_id: 2, label: 'no longer mine', canOptimize: false },
  ]
  flow.refreshCandidates()
  assert.equal(flow.optimizedRun.value, null)
  assert.equal(flow.ready.value, false)
  assert.deepEqual(flow.optimizedCandidates.value, [])
})

for (const existing of [true, false]) {
  test(`adopt confirmed HF only when the catalog model exists=${existing}`, async t => {
    const { flow, open } = setup(t, { post: async () => ({ data: document({ existing }) }) })
    await open()
    assert.equal(flow.hf.value, existing ? 'Org/Model' : '')
    assert.equal(flow.name.value, 'demo')
  })
}

test('correcting an existing model clears its inferred HF and checks the revised identity', async t => {
  const { flow, open, calls } = setup(t, { post: async (_path, body) => ({ data: body.name
    ? document({ name: body.name, hf: body.hf, display_name: 'Correct model' })
    : document({ existing: true, catalog: 'found', display_name: 'Wrong model', tags: ['wrong'] })
  }) })
  await open()
  assert.equal(flow.catalogStatus.value, 'found')
  assert.equal(flow.hf.value, 'Org/Model')

  flow.name.value = 'correct-model'
  assert.equal(flow.hf.value, '')
  assert.equal(flow.catalogStatus.value, '')
  assert.equal(flow.preview.value, null)
  flow.hf.value = 'Correct/Model'

  const body = await flow.prepare()
  assert.equal(calls.at(-1).body.name, 'correct-model')
  assert.equal(calls.at(-1).body.hf, 'Correct/Model')
  assert.equal(body.display_name, 'Correct model')
  assert.deepEqual(body.tags, [])
})

test('track publications discover metadata before explicit report preparation', async t => {
  const { flow, open, calls } = setup(t, { track: true })
  await open()
  assert.equal(calls.length, 1)
  assert.ok(flow.preview.value)
  await flow.generateReport()
  assert.equal(flow.reportId.value, 9)
  assert.equal(flow.preview.value.valid, true)
  const preview = calls.find(call => call.path === '/catalog-export/preview' && call.body.report_id)
  assert.equal(preview.body.report_id, 9)
  assert.equal(preview.body.track_slug, 'demo')
  await flow.generateReport()
  assert.equal(calls.filter(call => call.path === '/autoreport/jobs' && call.body).length, 1)
})

for (const source of ['saved report', 'completed job']) {
  test(`publication replaces a stale ${source} for the same runs`, async t => {
    let stale = source === 'saved report'
    const { flow, open, calls } = setup(t, {
      track: true,
      get: async path => ({ data: path === '/agent/v1/reports' && stale
        ? ['en', 'zh'].map((lang, index) => ({
          id: 71 + index, baseline_run_id: 1, attempt_run_ids: [2], lang,
        }))
        : [] }),
      post: async (path, body) => {
        if (path === '/autoreport/jobs') {
          return { data: { id: stale ? 11 : 10, status: 'done', report_ids: { zh: stale ? 73 : 72 } } }
        }
        const rejected = stale && body.report_id === 72
        return { data: document({
          existing: true, valid: !rejected,
          errors: rejected ? ['report 72 was generated from a different comparison snapshot'] : [],
        }) }
      },
    })
    await open()
    if (!stale) {
      assert.equal((await flow.prepare())?.report_id, 72)
      stale = true
    }
    const start = calls.length
    assert.equal((await flow.prepare())?.report_id, 73)
    assert.deepEqual(calls.slice(start).filter(c => c.path === '/catalog-export/preview')
      .map(c => c.body.report_id), [72, 73])
    assert.equal(calls.slice(start).filter(c => c.path === '/autoreport/jobs' && c.body).length, 1)
  })
}

test('publication stops after one refresh if the new report is also stale', async t => {
  const { flow, open, calls } = setup(t, {
    track: true,
    get: async path => ({ data: path === '/agent/v1/reports'
      ? [{ id: 72, baseline_run_id: 1, attempt_run_ids: [2], lang: 'zh' }]
      : [] }),
    post: async (path, body) => {
      if (path === '/autoreport/jobs') {
        return { data: { id: 10, status: 'done', report_ids: { zh: 73 } } }
      }
      const errors = body.report_id ? [
        `report ${body.report_id} was generated from a different comparison snapshot`,
        'an unrelated validation error',
      ] : []
      return { data: document({ existing: true, valid: !errors.length, errors }) }
    },
  })
  await open()
  assert.equal(await flow.prepare(), null)
  assert.equal(calls.filter(c => c.path === '/autoreport/jobs' && c.body).length, 1)
  assert.deepEqual(flow.preview.value.errors, [
    '对比报告与当前测量快照不一致，请重新生成报告并预览。',
    'an unrelated validation error',
  ])
})

test('editing draft fields invalidates the preview until preparation', async t => {
  const { flow, open } = setup(t)
  await open()
  flow.hf.value = 'Other/Model'
  assert.equal(flow.preview.value, null)
  const body = await flow.prepare()
  assert.equal(body.hf, 'Other/Model')
})

test('a pending preview cannot overwrite edited fields', async t => {
  let finish
  const { flow, props, open, settle } = setup(t, {
    post: () => new Promise(resolve => { finish = resolve }),
  })
  await open()
  flow.hf.value = 'Edited/Model'
  finish({ data: document({ existing: true }) })
  await settle()
  assert.equal(flow.preview.value, null)
  assert.equal(flow.hf.value, 'Edited/Model')
  assert.equal(flow.loading.value, false)
  props.modelValue = false
})

test('closing and reopening ignores the previous dialog preview response', async t => {
  const completions = []
  const { flow, props, open, settle } = setup(t, {
    post: () => new Promise(resolve => { completions.push(resolve) }),
  })
  await open()
  props.modelValue = false
  await settle()
  await open()
  completions[0]({ data: document({ name: 'obsolete' }) })
  await settle()
  assert.equal(flow.name.value, '')
  const reload = flow.load()
  completions[1]({ data: document({ name: 'current' }) })
  await reload
  await settle()
  assert.equal(flow.name.value, 'current')
})

test('simultaneous generation actions do not create duplicate report jobs', async t => {
  let finish
  const { flow, open, calls, settle } = setup(t, {
    track: true,
    get: () => new Promise(resolve => { finish = resolve }),
  })
  await open()
  const pending = flow.generateReport()
  await flow.generateReport()
  assert.equal(calls.filter(c => !c.body).length, 1)
  // Cancel before resolving; no obsolete request may start a report.
  flow.optimizedRun.value = 1
  flow.changePair()
  finish({ data: [] })
  await pending
  await settle()
  assert.equal(calls.filter(c => c.path === '/autoreport/jobs').length, 0)
  assert.equal(flow.reportId.value, null)
})

test('disposing the export stops late results from mutating state or starting work', async t => {
  let finish
  const { flow, open, scope, settle } = setup(t, {
    post: () => new Promise(resolve => { finish = resolve }),
  })
  await open()
  scope.stop()
  finish({ data: document() })
  await settle()
  assert.equal(flow.preview.value, null)
  assert.equal(flow.name.value, '')
})

test('a late environment decision cannot reload or report errors in a reopened dialog', async t => {
  const { flow, props, api, open, settle, calls } = setup(t)
  let fail
  api.put = () => new Promise((_resolve, reject) => { fail = reject })
  await open()
  const pending = flow.decide('TOKEN', false)
  props.modelValue = false
  await settle()
  await open()
  fail(new Error('obsolete environment decision'))
  await pending
  await settle()
  assert.equal(flow.error.value, '')
  assert.equal(calls.filter(call => call.path === '/catalog-export/preview').length, 1)
})

test('unified preparation resolves reports and returns only an explicitly confirmed draft', async t => {
  const { flow, open, calls } = setup(t, { track: true })
  await open()
  assert.equal(calls.some(c => c.path === '/autoreport/jobs'), false)
  assert.equal(await flow.prepare(), null)
  flow.hf.value = 'Confirmed/Model'
  const body = await flow.prepare()
  assert.equal(body.report_id, 9)
  assert.equal(body.hf, 'Confirmed/Model')
  assert.equal(calls.some(c => c.path.endsWith('/submit')), false)
})

test('unknown environment variables block publication until explicitly decided', async t => {
  const { flow, open } = setup(t, {
    post: async (_path, body) => ({ data: document({ existing: true, variants: [{ id: 'base', inputs:
      body.env_categories.CUSTOM ? [] : [{ kind: 'env', name: 'CUSTOM', category: 'unknown', action: 'left out' }],
    }] }) }),
  })
  await open()
  assert.equal(await flow.prepare(), null)
  await flow.decide('CUSTOM', false)
  const body = await flow.prepare()
  assert.equal(body.env_categories.CUSTOM, 'site')
})

test('closing during preparation never returns an obsolete draft', async t => {
  const { flow, props, api, open } = setup(t)
  await open()
  flow.hf.value = 'Confirmed/Model'
  let finish
  api.post = () => new Promise(resolve => { finish = resolve })
  const pending = flow.prepare()
  props.modelValue = false
  finish({ data: document() })
  assert.equal(await pending, null)
})

test('refreshing an editable draft adopts new candidates and a changed fixed baseline', async t => {
  const { flow, props, open, settle } = setup(t, { track: true })
  await open()
  flow.hf.value = 'Confirmed/Model'
  props.modelValue = false
  props.candidates = [{ run_id: 3, label: 'new base' }, { run_id: 4, label: 'new opt' }]
  props.initial = [{ run_id: 3, role: 'baseline' }, { run_id: 4, role: 'optimized' }]
  props.fixedBaselineRunId = 3
  props.modelValue = true
  flow.refreshCandidates()
  await settle()
  assert.deepEqual(flow.body().variants.map(v => v.run_id), [3, 4])
  assert.equal(flow.baselineRun.value, 3)
  assert.equal(flow.hf.value, 'Confirmed/Model')
  assert.equal(flow.reportId.value, null)
})

test('retrying preparation retries a failed report task instead of starting a duplicate', async t => {
  const { flow, open, calls } = setup(t, {
    track: true,
    get: async path => ({ data: path === '/autoreport/jobs/8' ? { id: 8, status: 'failed' } : [] }),
    post: async path => ({ data: path === '/catalog-export/preview' ? document({ existing: true })
      : path.endsWith('/retry') ? { id: 8, status: 'done', report_ids: { zh: 9 } }
      : { id: 8, status: 'failed', error: 'report failed' } }),
  })
  await open()
  assert.equal(await flow.prepare(), null)
  assert.equal(flow.reportFailed.value, true)
  const body = await flow.prepare()
  assert.equal(body.report_id, 9)
  assert.equal(calls.filter(c => c.path === '/autoreport/jobs' && c.body).length, 1)
  assert.equal(calls.filter(c => c.path === '/autoreport/jobs/8/retry').length, 1)
})

test('baseline-only publishes a sole public baseline without changing the default or generating reports', async t => {
  const { flow, props, open, settle, calls } = setup(t, { track: true })
  props.fixedBaselineRunId = 1
  props.candidates = [{ run_id: 1, label: 'public baseline', canOptimize: false }]
  await open()
  assert.equal(flow.ready.value, false)
  flow.baselineOnly.value = true
  await settle()
  flow.hf.value = 'Org/Model'
  await flow.generateReport()
  const body = await flow.prepare()
  assert.equal(body.baseline_only, true)
  assert.equal(body.default_variant, '')
  assert.equal(body.report_id, null)
  assert.deepEqual(body.variants.map(v => [v.run_id, v.role]), [[1, 'baseline']])
  assert.equal(calls.some(c => c.path.startsWith('/agent/') || c.path.startsWith('/autoreport/')), false)
  flow.baselineOnly.value = false
  await settle()
  assert.equal(flow.ready.value, false)
})

test('switching modes discards the old report and restores the track pair', async t => {
  const { flow, open, settle, calls } = setup(t, { track: true })
  await open()
  await flow.generateReport()
  assert.equal(flow.reportId.value, 9)
  const reportCalls = calls.filter(c => !c.path.startsWith('/catalog-export/')).length
  flow.baselineOnly.value = true
  await settle()
  assert.equal(flow.reportId.value, null)
  assert.equal(flow.reportStatus.value, '')
  assert.equal(flow.body().variants.length, 1)
  flow.baselineRun.value = 2
  flow.changePair()
  await settle()
  assert.deepEqual(flow.baselineCandidates.value.map(r => r.run_id), [1, 2])
  assert.deepEqual(flow.body().variants.map(v => [v.run_id, v.role]), [[2, 'baseline']])
  assert.equal(calls.filter(c => !c.path.startsWith('/catalog-export/')).length, reportCalls)
  flow.baselineOnly.value = false
  await settle()
  assert.equal(flow.ready.value, true)
  assert.deepEqual(flow.body().variants.map(v => v.role), ['baseline', 'optimized'])
  assert.equal(flow.body().default_variant, '')
})

test('baseline-only also works outside tracks and restores the previous selections', async t => {
  const { flow, open, settle } = setup(t)
  await open()
  flow.baselineOnly.value = true
  await settle()
  assert.equal(flow.body().variants.length, 1)
  assert.equal(flow.body().variants[0].role, 'baseline')
  flow.baselineOnly.value = false
  await settle()
  assert.deepEqual(flow.body().variants.map(v => [v.run_id, v.role]), [[1, 'baseline'], [2, 'optimized']])
})

test('switching to baseline-only cancels a pending report lookup and ignores its response', async t => {
  let finish
  const { flow, open, settle, calls } = setup(t, {
    track: true,
    get: () => new Promise(resolve => { finish = resolve }),
  })
  await open()
  const pending = flow.generateReport()
  flow.baselineOnly.value = true
  await settle()
  finish({ data: [{ id: 99, baseline_run_id: 1, attempt_run_ids: [2] }] })
  await pending
  assert.equal(flow.reportId.value, null)
  assert.equal(flow.reportStatus.value, '')
  assert.equal(flow.body().report_id, null)
  assert.equal(flow.preview.value.valid, true)
  assert.equal(calls.some(c => c.path === '/autoreport/jobs'), false)
})

test('hardware selects prefer the measured card labels and preserve typed per-variant values', async t => {
  const { flow, open } = setup(t, { post: async () => ({ data: document({
    gpu_products: { NVIDIA: ['nvidia-label'], ASCEND: ['ascend-label', 'second-label'] },
    variants: [
      { id: 'base', inputs: [], gpu_type: 'ASCEND', gpu_product: ['ascend-label'] },
      { id: 'fast', inputs: [], gpu_type: 'NVIDIA', gpu_product: ['nvidia-label'] },
    ],
  }) }) })
  await open()
  assert.deepEqual(flow.gpuFields.value.map(row => row.gpuProduct), [['ascend-label'], ['nvidia-label']])
  assert.deepEqual(flow.gpuFields.value[0].gpuOptions, ['ascend-label', 'second-label', 'nvidia-label'])
  flow.gpuFields.value[0].gpuProduct = ['typed-label']
  assert.equal(flow.preview.value, null)
  await flow.load()
  assert.deepEqual(flow.body().variants.map(row => row.gpu_product), [['typed-label'], ['nvidia-label']])
  assert.equal('gpu_product' in flow.body(), false)
})

test('CPU variants hide gpuProduct and clear stale accelerator labels', async t => {
  let cpu = false
  const { flow, open } = setup(t, { post: async () => ({ data: document({
    gpu_products: { ASCEND: ['ascend-label'] },
    variants: [
      { id: 'base', inputs: [], gpu_type: 'ASCEND', gpu_product: cpu ? [] : ['ascend-label'] },
      { id: 'fast', inputs: [], gpu_type: 'CPU', gpu_product: [] },
    ],
  }) }) })
  await open()
  assert.deepEqual(flow.gpuFields.value.map(row => row.run_id), [1])
  assert.deepEqual(flow.body().variants[1].gpu_product, [])
  cpu = true
  await flow.load()
  assert.equal(flow.gpuFields.value.length, 0)
  assert.deepEqual(flow.body().variants.map(row => row.gpu_product), [[], []])
})

test('the user default is forwarded unchanged and API validation blocks preparation', async t => {
  const { flow, open, calls } = setup(t, { post: async (path, body) => ({ data: document({
    valid: !body.default_variant,
    errors: body.default_variant ? ['A new default needs a tuning entry and report'] : [],
  }) }) })
  await open()
  flow.hf.value = 'Org/Model'
  flow.defaultVariant.value = 'published'
  assert.equal(await flow.prepare(), null)
  assert.equal(calls.at(-1).body.default_variant, 'published')
  assert.equal(flow.defaultVariant.value, 'published')
  assert.deepEqual(flow.preview.value.errors, ['A new default needs a tuning entry and report'])
})

test('422 preview responses retain actionable errors and warnings', async t => {
  const warnings = ['the same as the published X but for memory', 'no tuning result names it']
  const { flow, open } = setup(t, { post: async () => {
    throw { response: { data: document({ valid: false, errors: ['missing report'], warnings }) } }
  } })
  await open()
  assert.deepEqual(flow.preview.value.errors, ['missing report'])
  assert.deepEqual(flow.preview.value.warnings, warnings)
  assert.match(flow.warningAdvice(warnings[0]), /override/)
  assert.match(flow.warningAdvice(warnings[1]), /tuning/)
  assert.equal(await flow.prepare(), null)
})
