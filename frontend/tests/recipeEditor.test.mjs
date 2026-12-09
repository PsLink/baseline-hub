import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import * as vue from 'vue'
import { parse, compileScript } from 'vue/compiler-sfc'
import ts from 'typescript'
import { RECIPE_MAX_BYTES } from '../src/features/hub/utils/recipe.ts'

function mountEditor(t) {
  const source = readFileSync(new URL('../src/features/hub/components/RecipeEditor.vue', import.meta.url), 'utf8')
  const { descriptor } = parse(source)
  const script = compileScript(descriptor, { id: 'recipe-editor-test' })
  const code = ts.transpileModule(script.content, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const modules = {
    vue, '@/plugins/api': { useI18n: () => ({ t: key => key }) }, '../utils/recipe': { RECIPE_MAX_BYTES },
  }
  const context = vm.createContext({ exports: {}, require: name => modules[name] })
  vm.runInContext(code, context)
  const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode: () => null, nextSibling: () => null })
  const emitted = []
  const app = renderer.createApp({ ...context.exports.default, render: () => null }, {
    modelValue: 'existing', 'onUpdate:modelValue': text => emitted.push(text),
  })
  app.mount({})
  t.after(() => app.unmount())
  return { state: app._instance.setupState, props: app._instance.props, emitted }
}
const input = file => ({ target: { value: 'selected', files: [file] } })

test('file import preserves raw shell text and clears the native file input', async t => {
  const { state, emitted } = mountEditor(t)
  const yaml = '# comment\nvalues:\n  commandOverride: |\n    echo "${POD_IP}"\n'
  const event = input({ name: 'recipe.YAML', size: yaml.length, text: async () => yaml })
  await state.importFile(event)
  assert.deepEqual(emitted, [yaml])
  assert.equal(event.target.value, '')
})

test('wrong file types and oversized files never replace the existing draft', async t => {
  const { state, emitted } = mountEditor(t)
  for (const file of [{ name: 'recipe.json', size: 1 }, { name: 'recipe.yml', size: RECIPE_MAX_BYTES + 1 }]) {
    await state.importFile(input({ ...file, text: () => { throw new Error('must not read') } }))
    assert.ok(state.fileError)
  }
  assert.deepEqual(emitted, [])
})

test('edits and external draft replacement invalidate an unfinished file read', async t => {
  const { state, props, emitted } = mountEditor(t)
  let resolve
  const start = () => state.importFile(input({ name: 'recipe.yml', size: 1,
    text: () => new Promise(done => { resolve = done }),
  }))
  const first = start()
  state.edit('new edit')
  resolve('stale import')
  await first
  assert.deepEqual(emitted, ['new edit'])
  const second = start()
  props.modelValue = 'copied recipe'
  await vue.nextTick()
  resolve('another stale import')
  await second
  assert.deepEqual(emitted, ['new edit'])
})
