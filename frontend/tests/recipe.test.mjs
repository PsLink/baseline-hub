import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parse } from 'yaml'
import { hasRecipe, recipeIssue, savedRecipeYaml } from '../src/features/hub/utils/recipe.ts'

test('recipe syntax validation rejects blank, non-mappings and multiple documents', () => {
  assert.equal(recipeIssue('  ').key, 'required')
  for (const text of ['plain text', '[a, b]', 'null']) assert.equal(recipeIssue(text).key, 'mapping')
  assert.equal(recipeIssue('a: b\n---\nc: d').key, 'invalid')
  assert.equal(recipeIssue('字'.repeat(100_000)).key, 'tooLarge')
})

test('syntax validation supplies positions without leaking YAML content', () => {
  const issue = recipeIssue('values:\n  secret: [private-secret')
  assert.equal(issue.key, 'invalid')
  assert.equal(issue.line, 2)
  assert.ok(issue.column > 0)
  assert.equal(JSON.stringify(issue).includes('private-secret'), false)
})

test('saved recipes round trip nested scheduling config and shell text', () => {
  const recipe = { engine: 'vllm', values: { model: { gpus: '0' }, lws: { size: 2 },
    commandOverride: ['bash', '-c', 'echo "${POD_IP}"\nexec vllm serve /models\n'],
    resources: { requests: { 'volcano.sh/Ascend910B4-1': '8' } },
  } }
  assert.deepEqual(parse(savedRecipeYaml(recipe)), recipe)
  assert.equal(recipeIssue(savedRecipeYaml(recipe)), null)
  assert.equal(hasRecipe({}), false)
  assert.equal(hasRecipe([]), false)
  assert.equal(savedRecipeYaml(undefined), '')
})
