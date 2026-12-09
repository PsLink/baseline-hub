<script setup lang="ts">
import { onScopeDispose, ref, watch } from 'vue'
import { useI18n } from '@/plugins/api'
import { RECIPE_MAX_BYTES } from '../utils/recipe'

const props = defineProps<{ modelValue: string; disabled?: boolean }>()
const emit = defineEmits<{ (event: 'update:modelValue', value: string): void }>()
const { t } = useI18n()
const fileError = ref('')
let revision = 0
onScopeDispose(() => { revision++ })
watch(() => [props.modelValue, props.disabled], () => { revision++ })
function edit(value: string) {
  revision++
  fileError.value = ''
  emit('update:modelValue', value)
}
async function importFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || props.disabled) return
  const current = ++revision
  fileError.value = ''
  if (!/\.ya?ml$/i.test(file.name)) {
    fileError.value = t('baselineHub.recipe.fileType')
    return
  }
  if (file.size > RECIPE_MAX_BYTES) {
    fileError.value = t('baselineHub.recipe.tooLarge')
    return
  }
  try {
    const text = await file.text()
    if (revision === current) emit('update:modelValue', text)
  } catch {
    if (revision === current) fileError.value = t('baselineHub.recipe.fileReadFailed')
  }
}
</script>

<template>
  <div class="recipe-editor">
    <label class="file-label">
      <span>{{ t('baselineHub.recipe.importFile') }}</span>
      <input type="file" accept=".yaml,.yml" :disabled="props.disabled" @change="importFile" />
    </label>
    <div v-if="fileError" role="alert" class="warn tiny">{{ fileError }}</div>
    <el-input :model-value="props.modelValue" type="textarea" :rows="14" class="mono"
      :aria-label="t('baselineHub.recipe.yaml')" :placeholder="t('baselineHub.recipe.placeholder')"
      @update:model-value="edit" />
    <p class="muted tiny">{{ t('baselineHub.recipe.hint') }}</p>
  </div>
</template>

<style scoped>
.recipe-editor { width: 100%; }
.file-label { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 10px; }
.file-label input { max-width: 100%; }
p { margin: 8px 0 0; line-height: 1.6; }
</style>
