import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computed, effectScope, ref } from 'vue'
import { useSubmissionDraft } from '../src/features/hub/composables/useSubmissionDraft.ts'

const flush = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const entry = (overrides = {}) => ({
  id: 7, name: 'Original', version: 2, status: 'succeeded', engine: 'sglang',
  image: 'old:image', served_model_name: 'old-model', model_path: '/old', gpu_type: 'old-gpu',
  gpu_count: 8, precision: 'fp8', benchmark_slug: 'old-bench', max_run_minutes: 45,
  machine_count: 1, service_port: 30000, share_machine: true, notes: 'old notes',
  engine_args: { tp: 8 }, extra_env: { DEBUG: '1' }, extra_volumes: { '/cache': '/cache' },
  ...overrides,
})
const track = () => ({
  id: 3, slug: 'race', name: 'Race', served_model_name: 'fixed-model', model_path: '/fixed',
  gpu_type: 'fixed-gpu', precision: 'bf16', benchmark_slug: 'fixed-bench', ranking_metric: 'tps',
  max_run_minutes: 60, images: [{ image: 'verified:image', engine: 'sglang' }],
  contest_benchmark_id: 42,
})

function setup(t, options = {}) {
  const calls = [], submitted = [], errors = [], warnings = []
  const open = options.openRef ?? ref(options.open ?? true)
  const trackRef = ref(options.track ?? null)
  const resubmitOf = ref(options.resubmitOf ?? null)
  const scope = effectScope()
  const draft = scope.run(() => useSubmissionDraft({
    open, track: trackRef, resubmitOf, flagCatalog: ref(options.flagCatalog ?? {}),
    api: {
      get: options.get ?? (async () => ({ data: [] })),
      async post(url, body) {
        calls.push({ url, body })
        if (options.post) return options.post(url, body)
        return { data: url.endsWith('/parse') ? { engine_args: { tp: 8 } } : { id: 99 } }
      },
    },
    t: key => key,
    notify: { error: value => errors.push(value), warning: value => warnings.push(value) },
    errorText: (error, fallback) => error.message || fallback,
    onSubmitted: options.onSubmitted ?? (id => submitted.push(id)),
  }))
  t.after(() => scope.stop())
  return { ...draft, open, trackRef, resubmitOf, calls, submitted, errors, warnings, dispose: () => scope.stop() }
}

function inputCommand(draft, command = 'docker run image sglang serve --tp 8') {
  draft.form.value.command = command
  draft.onCommandInput()
}

test('immediate submit waits for current command and prevents a second submit', async t => {
  const compile = deferred()
  const d = setup(t, { post: url => url.endsWith('/parse') ? compile.promise : { data: { id: 9 } } })
  inputCommand(d)
  const pending = d.submit()
  assert.equal(d.busy.value, true)
  await d.submit()
  assert.equal(d.calls.length, 1)
  compile.resolve({ data: { engine_args: { tp: 8 } } })
  await pending
  assert.equal(d.calls.length, 2)
  assert.equal(d.calls[1].body.engine_args.tp, '8')
  assert.deepEqual(d.submitted, [9])
  assert.equal(d.busy.value, false)
})

test('failed or superseded compilation never sends a submission', async t => {
  const d = setup(t, { post: async () => { throw new Error('bad command') } })
  inputCommand(d)
  await d.submit()
  assert.equal(d.calls.length, 1)
  assert.equal(d.busy.value, false)
  assert.deepEqual(d.errors, ['bad command'])
})

test('closing during compilation prevents a submission', async t => {
  const compile = deferred()
  const d = setup(t, { post: () => compile.promise })
  inputCommand(d)
  const pending = d.submit()
  d.open.value = false
  compile.resolve({ data: { engine_args: { tp: 8 } } })
  await pending
  assert.equal(d.calls.length, 1)
  assert.deepEqual(d.submitted, [])
})

test('immediate JSON edits are flushed before reading submission rows', async t => {
  const d = setup(t)
  d.asJson.value = true
  d.focusedPane.value = 'args'
  d.form.value.argsText = '{"tp":8}'
  d.form.value.envText = '{"NCCL_DEBUG":"INFO"}'
  d.form.value.volumesText = '{"/cache":"/cache"}'
  d.onArgsText()
  d.onPaneBlur('args')
  await d.submit()
  assert.deepEqual(d.calls[0].body.engine_args, { tp: '8' })
  assert.deepEqual(d.calls[0].body.extra_env, { NCCL_DEBUG: 'INFO' })
  assert.deepEqual(d.calls[0].body.extra_volumes, { '/cache': '/cache' })
  assert.equal(d.jsonBad.value.args, false)
})

test('advanced row edits invalidate older command compilation', async t => {
  const compile = deferred()
  const d = setup(t, { post: () => compile.promise })
  inputCommand(d)
  const pending = d.submit()
  d.argRows.value = [{ key: 'tp', mode: 'text', value: '2', on: true }]
  d.onUiEdit()
  compile.resolve({ data: { engine_args: { tp: 16 } } })
  await pending
  assert.equal(d.parsing.value, false)
  assert.equal(d.argRows.value[0].value, '2')
  assert.equal(d.calls.length, 1)
})

test('switching from JSON to rows before debounce still flushes new JSON', async t => {
  const d = setup(t)
  d.asJson.value = true
  d.form.value.argsText = '{"tp":16}'
  d.onArgsText()
  d.asJson.value = false
  await d.submit()
  assert.equal(d.calls[0].body.engine_args.tp, '16')
})

test('invalid JSON blocks submission even before debounce validation runs', async t => {
  const d = setup(t)
  d.asJson.value = true
  d.form.value.argsText = '{'
  d.onArgsText()
  await d.submit()
  assert.equal(d.calls.length, 0)
  assert.equal(d.busy.value, false)
  assert.equal(d.errors.length, 1)
})

test('unconfirmed responses block retries until the user acknowledges checking records', async t => {
  const d = setup(t, { post: async () => { throw new Error('connection lost') } })
  await d.submit()
  assert.equal(d.uncertain.value, true)
  assert.equal(d.warnings.length, 1)
  await d.submit()
  assert.equal(d.calls.length, 1)
  d.uncertain.value = false
  await d.submit()
  assert.equal(d.calls.length, 2)
})

test('server errors are uncertain but validation errors permit retry', async t => {
  for (const [status, uncertain] of [[503, true], [422, false]]) {
    const d = setup(t, { post: async () => { throw { response: { status } } } })
    await d.submit()
    assert.equal(d.uncertain.value, uncertain)
  }
})

test('an accepted recipe is not reported as a failed request when its success handler throws', async t => {
  // As in the dialog's v-model, emitting close need not update the prop until
  // the parent renders. The error must not depend on that render timing.
  const open = computed({ get: () => true, set: () => {} })
  const failure = new Error('success handler failed')
  const d = setup(t, {
    track: track(), openRef: open,
    onSubmitted: () => { throw failure },
  })
  d.mode.value = 'recipe'
  d.form.value.name = 'Recipe'
  d.form.value.recipe_text = 'engine: vllm\nvalues: {}\n'

  await assert.rejects(d.submit(), error => error === failure)
  assert.equal(d.calls.length, 1)
  assert.equal(d.uncertain.value, false)
  assert.deepEqual(d.errors, [])
  assert.deepEqual(d.warnings, [])
  assert.equal(d.busy.value, false)
})

test('resubmission initializes immediately and uses version endpoint without immutable identity', async t => {
  const d = setup(t, { resubmitOf: entry() })
  assert.equal(d.form.value.name, 'Original')
  assert.equal(d.argRows.value[0].value, '8')
  await d.submit()
  const { url, body } = d.calls[0]
  assert.equal(url, '/baseline-hub/submissions/7/resubmit')
  assert.equal(body.model_path, '/old')
  assert.equal(body.engine, undefined)
  assert.equal(body.served_model_name, undefined)
})

test('track copies keep fixed fields and verified image while copying launch config', async t => {
  const source = entry()
  const d = setup(t, { track: track(), get: async url => ({ data: url === '/auth/me' ? { username: 'Ada', has_contest_token: true } : [source] }) })
  await flush()
  d.startFrom(7)
  assert.equal(d.form.value.name, 'Original (copy)')
  assert.equal(d.form.value.notes, '')
  assert.equal(d.form.value.model_path, '/fixed')
  assert.equal(d.form.value.image, 'verified:image')
  assert.equal(d.hasSavedToken.value, true)
  assert.equal(d.publishedAs.value, 'Ada')
  assert.equal(d.copiedFrom.value.id, 7)
  await d.submit()
  const { url, body } = d.calls[0]
  assert.equal(url, '/baseline-hub/tracks/race/submissions')
  assert.equal(body.engine_args.tp, '8')
  assert.equal(body.gpu_count, undefined)
  assert.equal(body.model_path, undefined)
  assert.equal(body.contest_api_token, '')
})

test('track resubmission sends only editable configuration', async t => {
  const d = setup(t, { track: track(), resubmitOf: entry({ image: 'verified:image' }) })
  await d.submit()
  assert.equal(d.calls[0].url, '/baseline-hub/submissions/7/resubmit')
  assert.equal(d.calls[0].body.model_path, undefined)
  assert.equal(d.calls[0].body.image, 'verified:image')
})

test('copying replaces pending command compilation and free-form configuration', async t => {
  const compile = deferred()
  const d = setup(t, { get: async () => ({ data: [entry()] }), post: () => compile.promise })
  await flush()
  inputCommand(d)
  const pending = d.submit()
  d.startFrom(7)
  compile.resolve({ data: { image: 'late:image', engine_args: { tp: 16 } } })
  await pending
  assert.equal(d.form.value.image, 'old:image')
  assert.equal(d.argRows.value[0].value, '8')
  assert.equal(d.calls.length, 1)
})

test('node validation uses world size and per-node GPU ask', async t => {
  const d = setup(t)
  d.form.value.machine_count = 3
  d.form.value.argsText = '{"tp":8}'
  await d.submit()
  assert.equal(d.calls.length, 0)
  d.form.value.machine_count = 2
  await d.submit()
  assert.equal(d.calls.length, 0)
  d.form.value.gpu_count = 4
  await d.submit()
  assert.equal(d.calls[0].body.machine_count, 2)
  assert.equal(d.calls[0].body.gpu_count, 4)
})

test('explicit discard ignores an old compile and clears rows and focus', async t => {
  const compile = deferred()
  const d = setup(t, { post: () => compile.promise })
  inputCommand(d)
  d.commandFocused.value = true
  d.focusedPane.value = 'args'
  const pending = d.submit()
  d.discardDraft()
  d.open.value = false
  d.open.value = true
  compile.resolve({ data: { image: 'late:image', engine_args: { tp: 16 } } })
  await pending
  assert.equal(d.form.value.image, '')
  assert.deepEqual(d.argRows.value, [])
  assert.equal(d.commandFocused.value, false)
  assert.equal(d.focusedPane.value, '')
  assert.equal(d.busy.value, false)
})

test('late submission success or error cannot close or poison a reopened draft', async t => {
  for (const fail of [false, true]) {
    const response = deferred()
    const d = setup(t, { post: () => response.promise })
    const pending = d.submit()
    d.discardDraft()
    d.open.value = false
    d.open.value = true
    if (fail) response.reject(new Error('late outage'))
    else response.resolve({ data: { id: 88 } })
    await pending
    assert.equal(d.open.value, true)
    assert.equal(d.uncertain.value, false)
    assert.deepEqual(d.submitted, [])
    assert.deepEqual(d.errors, [])
  }
})

test('late account and source-entry reads cannot overwrite a new session', async t => {
  const account = deferred(), entries = deferred()
  let reads = 0
  const d = setup(t, { track: track(), get: url => {
    if (++reads <= 2) return url === '/auth/me' ? account.promise : entries.promise
    return Promise.resolve({ data: url === '/auth/me' ? { username: 'New' } : [] })
  } })
  d.open.value = false
  d.open.value = true
  await flush()
  account.resolve({ data: { username: 'Old', has_contest_token: true } })
  entries.resolve({ data: [entry()] })
  await flush()
  assert.equal(d.publishedAs.value, 'New')
  assert.equal(d.hasSavedToken.value, false)
  assert.deepEqual(d.entries.value, [])
})

test('scope disposal cancels debounces and ignores in-flight responses', async t => {
  const compile = deferred()
  const d = setup(t, { post: () => compile.promise })
  inputCommand(d)
  const pending = d.submit()
  d.dispose()
  compile.resolve({ data: { image: 'late:image', engine_args: { tp: 16 } } })
  await pending
  await new Promise(resolve => setTimeout(resolve, 650))
  assert.equal(d.calls.length, 1)
  assert.equal(d.form.value.image, '')
  assert.deepEqual(d.submitted, [])
})


test('scope disposal cancels command and JSON debounces before they run', async t => {
  const d = setup(t)
  inputCommand(d)
  d.form.value.envText = '{"LATE":"1"}'
  d.onEnvText()
  d.dispose()
  await new Promise(resolve => setTimeout(resolve, 650))
  assert.equal(d.calls.length, 0)
  assert.deepEqual(d.envRows.value, [])
})

test('an obsolete request cannot clear the busy state of a new submission', async t => {
  const old = deferred(), current = deferred()
  let requests = 0
  const d = setup(t, { post: () => ++requests === 1 ? old.promise : current.promise })
  const first = d.submit()
  d.open.value = false
  d.open.value = true
  const second = d.submit()
  old.resolve({ data: { id: 1 } })
  await first
  assert.equal(d.busy.value, true)
  assert.deepEqual(d.submitted, [])
  current.resolve({ data: { id: 2 } })
  await second
  assert.equal(d.busy.value, false)
  assert.deepEqual(d.submitted, [2])
})

test('invalid JSON reveals its exact advanced group before sending anything', async t => {
  const d = setup(t)
  d.form.value.envText = '{invalid'
  await d.submit()
  assert.deepEqual(d.advanced.value, ['launch'])
  assert.equal(d.asJson.value, true)
  assert.equal(d.validationTarget.value, 'env')
  assert.equal(d.jsonBad.value.env, true)
  assert.equal(d.calls.length, 0)
})

test('invalid multi-node placement reveals resource settings', async t => {
  const d = setup(t, { track: track() })
  d.form.value.machine_count = 3
  d.form.value.argsText = '{"tp":8}'
  await d.submit()
  assert.equal(d.validationTarget.value, 'nodes')
  assert.deepEqual(d.advanced.value, ['placement'])
  assert.equal(d.calls.length, 0)
})

test('server field validation opens the corresponding settings without marking submission uncertain', async t => {
  const d = setup(t, { post: async () => {
    const error = new Error('Invalid environment')
    error.response = { status: 422, data: { detail: [{ loc: ['body', 'extra_env'], msg: 'invalid' }] } }
    throw error
  } })
  await d.submit()
  assert.equal(d.validationTarget.value, 'env')
  assert.deepEqual(d.advanced.value, ['launch'])
  assert.equal(d.uncertain.value, false)
})


test('draft changes survive reopening only in the same track and explicit discard resets them', async t => {
  const d = setup(t, { track: track() })
  assert.equal(d.dirty.value, false)
  d.form.value.name = 'My draft'
  assert.equal(d.dirty.value, true)
  d.open.value = false
  d.open.value = true
  assert.equal(d.form.value.name, 'My draft')
  d.discardDraft()
  assert.equal(d.form.value.name, '')
  assert.equal(d.dirty.value, false)
  d.form.value.name = 'Other draft'
  d.open.value = false
  d.trackRef.value = { ...track(), id: 99, slug: 'different' }
  d.open.value = true
  assert.equal(d.form.value.name, '')
})

test('reopening a command draft still compiles before sending and success clears it', async t => {
  const d = setup(t)
  inputCommand(d)
  d.open.value = false
  d.open.value = true
  await d.submit()
  assert.match(d.calls[0].url, /\/parse$/)
  assert.equal(d.calls.at(-1).body.engine_args.tp, '8')
  d.open.value = true
  assert.equal(d.form.value.command, '')
  assert.equal(d.dirty.value, false)
})


test('closing and reopening cannot clear an unconfirmed submission outcome', async t => {
  const d = setup(t, { post: async () => { throw new Error('lost response') } })
  await d.submit()
  d.open.value = false
  d.open.value = true
  assert.equal(d.uncertain.value, true)
  await d.submit()
  assert.equal(d.calls.length, 1)
})

test('a prefilled version with a different verified engine starts clean', async t => {
  const d = setup(t, { track: { ...track(), images: [
    { image: 'sglang:image', engine: 'sglang' }, { image: 'vllm:image', engine: 'vllm' },
  ] }, resubmitOf: entry({ image: 'vllm:image', engine: 'vllm' }) })
  await flush()
  assert.equal(d.form.value.engine, 'vllm')
  assert.equal(d.dirty.value, false)
})

const recipeYaml = '# keep comment\nengine: vllm\nchart:\n  name: vllm\nvalues:\n  commandOverride:\n    - bash\n    - -c\n    - |\n      echo "${POD_IP}"\n'

test('recipe submission keeps exact YAML and ignores hidden invalid command JSON', async t => {
  const d = setup(t, { track: track() })
  d.form.value.name = 'Recipe'
  d.form.value.argsText = '{'
  d.form.value.command = 'stale command'
  d.mode.value = 'recipe'
  d.form.value.recipe_text = recipeYaml
  d.form.value.recipe_source = 'model/variant'
  await d.submit()
  assert.equal(d.calls.length, 1)
  const { body } = d.calls[0]
  assert.equal(body.recipe_text, recipeYaml)
  assert.equal(body.recipe_source, 'model/variant')
  for (const key of ['image', 'command', 'engine_args', 'extra_env', 'extra_volumes', 'machine_count', 'service_port']) {
    assert.equal(key in body, false, key)
  }
})

test('recipe and command drafts survive mode switches and reopen', async t => {
  const d = setup(t, { track: track() })
  d.form.value.command = 'my command'
  d.mode.value = 'recipe'
  d.form.value.recipe_text = recipeYaml
  d.open.value = false
  d.open.value = true
  assert.equal(d.mode.value, 'recipe')
  assert.equal(d.form.value.recipe_text, recipeYaml)
  d.mode.value = 'command'
  assert.equal(d.form.value.command, 'my command')
})

test('recipe syntax errors prevent a write and target the YAML editor', async t => {
  const d = setup(t, { track: track() })
  d.mode.value = 'recipe'
  d.form.value.recipe_text = 'values: [broken'
  await d.submit()
  assert.equal(d.calls.length, 0)
  assert.equal(d.validationTarget.value, 'recipe_text')
})

test('recipe evolution restores saved recipe and sends no source or launch defaults', async t => {
  const d = setup(t, { track: track(), resubmitOf: entry({
    recipe: { engine: 'vllm', chart: { name: 'vllm' }, values: { commandOverride: ['bash', '-c', 'echo hi'] } },
    recipe_source: 'model/variant',
  }) })
  assert.equal(d.mode.value, 'recipe')
  assert.match(d.form.value.recipe_text, /commandOverride:/)
  await d.submit()
  assert.equal(d.calls[0].url, '/baseline-hub/submissions/7/resubmit')
  for (const key of ['recipe_source', 'machine_count', 'engine_args', 'extra_env', 'extra_volumes']) {
    assert.equal(key in d.calls[0].body, false, key)
  }
})

test('pending command parsing cannot rewrite a recipe draft', async t => {
  const compile = deferred()
  const d = setup(t, { track: track(), post: url => url.endsWith('/parse') ? compile.promise : { data: { id: 9 } } })
  inputCommand(d)
  const pending = d.submit()
  d.mode.value = 'recipe'
  d.form.value.recipe_text = recipeYaml
  compile.resolve({ data: { engine_args: { tp: 16 }, image: 'other', track: { image_verified: true } } })
  await pending
  assert.equal(d.calls.length, 1)
  assert.equal(d.form.value.recipe_text, recipeYaml)
  assert.equal(d.form.value.image, 'verified:image')
})

test('copying a historical recipe keeps its entire structured config and source', async t => {
  const prior = entry({ recipe: { engine: 'vllm', values: {
    lws: { size: 2 }, resources: { limits: { 'volcano.sh/Ascend910B4-1': '8' } },
    commandOverride: ['bash', '-c', 'echo "${POD_IP}"'],
  } }, recipe_source: 'model/variant' })
  const d = setup(t, { track: track(), get: async () => ({ data: [prior] }) })
  await flush()
  d.startFrom(prior.id)
  assert.equal(d.mode.value, 'recipe')
  assert.equal(d.form.value.recipe_source, 'model/variant')
  assert.match(d.form.value.recipe_text, /volcano.sh\/Ascend910B4-1/)
  await d.submit()
  assert.equal(d.calls[0].body.recipe_source, 'model/variant')
  assert.match(d.calls[0].body.recipe_text, /\$\{POD_IP\}/)
})

test('explicit recipe image overrides are sent without changing command image', async t => {
  const d = setup(t, { track: track() })
  d.mode.value = 'recipe'
  d.form.value.recipe_text = recipeYaml
  d.form.value.recipe_image = 'verified:override'
  await d.submit()
  assert.equal(d.calls[0].body.image, 'verified:override')
  assert.equal(d.form.value.image, 'verified:image')
})

test('discarding a recipe draft clears a suspended dirty command', async t => {
  const d = setup(t, { track: track() })
  inputCommand(d)
  d.mode.value = 'recipe'
  d.discardDraft()
  assert.equal(d.mode.value, 'command')
  await d.submit()
  assert.equal(d.calls.filter(call => call.url.endsWith('/submissions')).length, 1)
  assert.equal(d.calls.length, 1)
})

test('mode switches preserve pending JSON edits across later image changes', async t => {
  const d = setup(t, { track: track() })
  d.argRows.value = [{ key: 'tp', mode: 'text', value: '8', on: true }]
  d.onUiEdit()
  d.form.value.argsText = '{"tp":16}'
  d.form.value.envText = '{"CUSTOM":"new"}'
  d.form.value.volumesText = '{"/cache":"/cache:ro"}'
  d.onArgsText()
  d.onEnvText()
  d.onVolumesText()
  d.mode.value = 'recipe'
  d.mode.value = 'command'
  d.form.value.image = 'new:image'
  d.onUiEdit()
  await d.submit()
  assert.deepEqual(d.calls[0].body.engine_args, { tp: '16' })
  assert.deepEqual(d.calls[0].body.extra_env, { CUSTOM: 'new' })
  assert.deepEqual(d.calls[0].body.extra_volumes, { '/cache': '/cache:ro' })
})

test('switching modes preserves invalid JSON until the user corrects it', async t => {
  const d = setup(t, { track: track() })
  d.form.value.argsText = '{broken'
  d.onArgsText()
  d.mode.value = 'recipe'
  d.mode.value = 'command'
  d.onUiEdit()
  assert.equal(d.form.value.argsText, '{broken')
  await d.submit()
  assert.equal(d.calls.length, 0)
})

test('a newly parsed complete command replaces previously invalid JSON', async t => {
  const d = setup(t, { track: track() })
  d.form.value.argsText = '{broken'
  d.onArgsText()
  d.mode.value = 'recipe'
  d.mode.value = 'command'
  inputCommand(d)
  await d.submit()
  assert.equal(d.calls.length, 2)
  assert.equal(d.calls[1].body.engine_args.tp, '8')
  assert.equal(d.jsonBad.value.args, false)
})

const frozenScan = { mode: 'linear', min: 4, max: 18, points: 5,
  resolved_concurrencies: [4, 8, 11, 15, 18], sampling_version: 1, benchmark_config_hash: 'frozen' }
const bfclGet = async url => ({ data: url.endsWith('/benchmark')
  ? { modules: [{ module_name: 'bfcl_v4' }] } : [] })

test('standalone BFCL enables scan submission for a new track entry', async t => {
  const d = setup(t, { track: track(), get: bfclGet })
  await flush()
  assert.equal(d.canScan.value, true)
  Object.assign(d.form.value, { name: 'Scan', scanEnabled: true, scanMin: 4, scanMax: 18, scanPoints: 5 })
  assert.deepEqual(d.scanPoints.value, [4, 8, 11, 15, 18])
  await d.submit()
  assert.deepEqual(d.calls.at(-1).body.bfcl_sweep, { mode: 'linear', min: 4, max: 18, points: 5 })
})

test('BFCL evolution restores only editable plan fields and explicitly clears a disabled scan', async t => {
  const d = setup(t, { track: track(), get: bfclGet,
    resubmitOf: entry({ track_id: 3, bfcl_sweep: frozenScan }) })
  await flush()
  assert.equal(d.form.value.scanEnabled, true)
  assert.equal(d.form.value.scanMin, 4)
  d.form.value.scanEnabled = false
  await d.submit()
  assert.equal(d.calls.at(-1).body.bfcl_sweep, null)
})

test('BFCL recipe evolution sends plan without frozen fields or launch defaults', async t => {
  const d = setup(t, { track: track(), get: bfclGet,
    resubmitOf: entry({ track_id: 3, bfcl_sweep: frozenScan }) })
  await flush()
  d.mode.value = 'recipe'
  d.form.value.recipe_text = 'engine: vllm\n'
  await d.submit()
  const body = d.calls.at(-1).body
  assert.deepEqual(body.bfcl_sweep, { mode: 'linear', min: 4, max: 18, points: 5 })
  assert.equal(body.recipe_text, 'engine: vllm\n')
  assert.equal('engine_args' in body, false)
})

test('mixed BFCL benchmarks do not enable scans and invalid ranges prevent writes', async t => {
  const mixed = setup(t, { track: track(), get: async () => ({ data: {
    modules: [{ module_name: 'bfcl_v4' }, { module_name: 'perf_guidellm_sweep' }],
  } }) })
  const d = setup(t, { track: track(), get: bfclGet })
  await flush()
  assert.equal(mixed.canScan.value, false)
  Object.assign(d.form.value, { scanEnabled: true, scanMin: 1, scanMax: 3, scanPoints: 5 })
  await d.submit()
  assert.equal(d.calls.length, 0)
  assert.equal(d.validationTarget.value, 'bfcl')
})
