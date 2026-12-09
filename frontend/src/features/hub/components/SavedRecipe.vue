<script setup lang="ts">
import { computed } from 'vue'
import { ElMessage } from 'element-plus'
import { useI18n } from '@/plugins/api'
import { hasRecipe, savedRecipeYaml } from '../utils/recipe'

const props = defineProps<{ recipe?: Record<string, unknown>; source?: string; filename: string }>()
const { t } = useI18n()
const present = computed(() => hasRecipe(props.recipe))
const yaml = computed(() => savedRecipeYaml(props.recipe))
async function copy() {
  try {
    await navigator.clipboard.writeText(yaml.value)
    ElMessage.success(t('baselineHub.recipe.copied'))
  } catch { ElMessage.error(t('baselineHub.recipe.copyFailed')) }
}
function download() {
  const url = URL.createObjectURL(new Blob([yaml.value], { type: 'application/yaml;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `${props.filename.replace(/[^a-zA-Z0-9_.-]/g, '-')}.yaml`
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
</script>

<template>
  <details v-if="present" class="saved-recipe raw">
    <summary>{{ t('baselineHub.recipe.saved') }}</summary>
    <p v-if="source" class="mono">{{ t('baselineHub.recipe.source') }}: {{ source }}</p>
    <p class="muted tiny">{{ t('baselineHub.recipe.normalized') }}</p>
    <div class="actions">
      <el-button size="small" @click="copy">{{ t('baselineHub.recipe.copy') }}</el-button>
      <el-button size="small" @click="download">{{ t('baselineHub.recipe.download') }}</el-button>
    </div>
    <pre class="mono">{{ yaml }}</pre>
  </details>
</template>

<style scoped>
.saved-recipe { margin: 16px 0; }
summary { cursor: pointer; }
p { overflow-wrap: anywhere; }
.actions { display: flex; gap: 8px; }
pre { max-height: 480px; overflow: auto; white-space: pre; padding: 12px; background: var(--el-fill-color-light); }
</style>
