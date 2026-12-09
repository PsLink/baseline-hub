<script setup lang="ts">
/** The submit dialog. An entry arrives as a pasted cookbook command, so that
 *  is what the dialog asks for up front: a name, the image and the command.
 *  The platform compiles the command as you type and shows what will run;
 *  the parsed flags, env vars and volumes stay editable under Advanced, as
 *  rows or as JSON, and every edit there rebuilds the command.
 *
 *  In TRACK mode the track supplies everything it fixes: the weights path,
 *  served name, card type, precision and benchmark are shown locked, the
 *  image is a dropdown of the verified list, card count is read off the
 *  config, and a pasted command's fixed parts are replaced and reported —
 *  never silently. Without a track it is the free-form (admin) path.
 *
 *  "Start from" copies an earlier entry's config into a new entry; evolving
 *  an entry into its next version is the entry page's job.
 */
import RecipeEditor from './RecipeEditor.vue'
import { CopyDocument } from '@element-plus/icons-vue'
import { onBeforeRouteLeave } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api, apiErrorText, ConfigChips, InfoHint, useI18n } from '@/plugins/api'
import type { BaselineSubmission, BaselineTrack, FlagSpec } from '../types'
import { useSubmissionDraft } from '../composables/useSubmissionDraft'

const props = defineProps<{
  modelValue: boolean
  track?: BaselineTrack | null
  resubmitOf?: BaselineSubmission | null
  gpuTypes: string[]
  flagCatalog: Record<string, FlagSpec[]>
}>()
const emit = defineEmits<{
  (e: 'update:modelValue', open: boolean): void
  (e: 'submitted', id: number): void
}>()

const { t, locale } = useI18n()

const open = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v),
})
const track = computed(() => props.track ?? null)
const resubmitOf = computed(() => props.resubmitOf ?? null)
const {
  canScan, scanPoints, mode, recipeLocked, dirty, discardDraft, contestBoard, hasSavedToken, publishedAs, advanced, asJson,
  busy, uncertain, validationTarget, validationMessage, validationRevision, revealValidation, parsing, parseReport, trackReport, form,
  argRows, envRows, volRows, jsonBad, commandFocused, focusedPane,
  cardsFromRows, supportsNodes, nodeCount, perNodeCards, nodesBad, parsedArgs,
  entries, fromId, copiedFrom,
  isKnown, onArgKeyBlur, onUiEdit, onArgsText, onEnvText, onVolumesText,
  onCommandInput, onCommandBlur, onPaneBlur, useSuggestedImage,
  entryLabel, startFrom, submit,
} = useSubmissionDraft({
  open, track, resubmitOf, flagCatalog: computed(() => props.flagCatalog),
  api, t, notify: ElMessage, errorText: apiErrorText,
  onSubmitted: (id) => emit('submitted', id),
})

const text = (zh: string, en: string) => locale.value === 'zh' ? zh : en
async function requestClose(done?: () => void) {
  if (busy.value) return
  if (dirty.value) {
    try {
      await ElMessageBox.confirm(text('配置草稿将保留在当前页面，离开页面后会丢失。', 'Your draft stays on this page until you leave.'),
        text('关闭配置编辑？', 'Close configuration editor?'), {
          confirmButtonText: text('保留草稿并关闭', 'Keep draft and close'),
          cancelButtonText: text('继续编辑', 'Keep editing'), type: 'warning',
        })
    } catch { return }
  }
  if (done) done()
  else open.value = false
}
async function discardAndClose() {
  if (busy.value || uncertain.value) return
  try {
    await ElMessageBox.confirm(text('放弃当前配置的所有修改？', 'Discard all changes to this configuration?'),
      text('放弃草稿', 'Discard draft'), {
        confirmButtonText: text('放弃修改', 'Discard changes'), cancelButtonText: text('继续编辑', 'Keep editing'), type: 'warning',
      })
  } catch { return }
  discardDraft()
  open.value = false
}
onBeforeRouteLeave(async () => {
  if (busy.value) return false
  if (!dirty.value) return true
  try {
    await ElMessageBox.confirm(text('离开页面会丢失配置草稿。', 'Leaving this page will discard your configuration draft.'),
      text('离开页面？', 'Leave page?'), {
        confirmButtonText: text('放弃修改并离开', 'Discard and leave'), cancelButtonText: text('继续编辑', 'Keep editing'), type: 'warning',
      })
    return true
  } catch { return false }
})
function guardUnload(event: BeforeUnloadEvent) {
  if (!dirty.value && !busy.value) return
  event.preventDefault()
  event.returnValue = ''
}
onMounted(() => window.addEventListener?.('beforeunload', guardUnload))
onBeforeUnmount(() => window.removeEventListener?.('beforeunload', guardUnload))

const parsedKeys = computed(() => Object.keys(parsedArgs.value))
const extrasLine = computed(() => {
  const parts: string[] = []
  const env = envRows.value.filter((r) => r.key.trim()).length
  const vols = volRows.value.filter((r) => r.host.trim() && r.target.trim()).length
  if (env) parts.push(t('baselineHub.submit.envCount', { n: env }))
  if (vols) parts.push(t('baselineHub.submit.volumeCount', { n: vols }))
  return parts.join(' · ')
})
const dialogBody = ref<HTMLElement | null>(null)
const groupCounts = computed(() => {
  const f = form.value
  return {
    launch: argRows.value.filter((row) => row.key.trim()).length
      + envRows.value.filter((row) => row.key.trim()).length
      + volRows.value.filter((row) => row.host.trim() || row.target.trim()).length,
    placement: Number(f.service_port !== 28200) + Number(nodeCount.value > 1)
      + Number(f.share_machine) + Number(!track.value && !!f.gpu_type),
    measurement: Number(!!f.benchmark_slug) + Number(!!f.target_metric)
      + Number(f.max_run_minutes !== 150),
    publishing: Number(!!f.contributor.trim()) + Number(!!f.contest_api_token.trim())
      + Number(!!f.notes.trim()) + Number(f.is_baseline),
  }
})
function validationElement() {
  const field = validationTarget.value
  if (!open.value || !field) return null
  return dialogBody.value?.querySelector<HTMLElement>(`[data-field="${field}"] input, [data-field="${field}"] textarea`) ?? null
}
let validationObserver: ResizeObserver | null = null
function stopValidationObserver() {
  validationObserver?.disconnect()
  validationObserver = null
}
onBeforeUnmount(stopValidationObserver)
watch(open, (value) => { if (!value) stopValidationObserver() })
watch(validationTarget, (value) => { if (!value) stopValidationObserver() })
watch(validationRevision, async () => {
  const revision = validationRevision.value
  await nextTick()
  if (revision !== validationRevision.value) return
  stopValidationObserver()
  const target = validationElement()
  if (!target) return
  const align = () => {
    if (open.value && revision === validationRevision.value && document.activeElement === target) {
      target.scrollIntoView({ block: 'nearest', behavior: 'auto' })
    }
  }
  target.focus()
  align()
  const group = target.closest('.el-collapse-item__wrap')
  if (group) {
    validationObserver = new ResizeObserver(align)
    validationObserver.observe(group)
  }
})
watch(() => [form.value.name, form.value.image, form.value.model_path, form.value.command,
  form.value.argsText, form.value.envText, form.value.volumesText, form.value.machine_count,
  form.value.gpu_count, form.value.service_port, form.value.contributor, form.value.contest_api_token,
  form.value.recipe_text, form.value.recipe_source, form.value.recipe_image],
(values, previous) => {
  const fields = ['name', 'image', 'model_path', 'command', 'args', 'env', 'vols', 'nodes',
    'gpu', 'placement', 'publishing', 'publishing', 'recipe_text', 'recipe_source', 'recipe_image']
  if (fields.some((field, index) => field === validationTarget.value && values[index] !== previous[index])) {
    validationTarget.value = ''
    validationMessage.value = ''
  }
})

async function submitWithValidation() {
  if (busy.value || uncertain.value) return
  validationTarget.value = ''
  const required = [
    { field: 'name', value: form.value.name, message: t('baselineHub.submit.nameRequired') },
    ...(mode.value === 'command' ? [{ field: 'image', value: form.value.image, message: t('baselineHub.submit.imageRequired') }] : []),
    ...(!track.value ? [{ field: 'model_path', value: form.value.model_path,
      message: t('baselineHub.submit.modelRequired') }] : []),
  ].find((item) => !item.value.trim())
  if (required) {
    await nextTick()
    revealValidation(required.field, required.message)
    return
  }
  await submit()
}

const title = computed(() => {
  const s = resubmitOf.value
  if (s) return locale.value === 'zh' ? `基于 ${s.name} 提交 v${s.version + 1}` : `Evolve ${s.name} to v${s.version + 1}`
  return track.value
    ? (locale.value === 'zh' ? `提交配置 · ${track.value.name}` : `Enter track · ${track.value.name}`)
    : (locale.value === 'zh' ? '提交独立评测' : 'Submit baseline (free-form)')
})
</script>

<template>
  <el-dialog v-model="open" :title="title" width="860px" top="4vh" class="hub-dialog" :before-close="requestClose" :close-on-click-modal="false">
    <div ref="dialogBody" class="submission-content">
    <el-alert v-if="uncertain" type="warning" :closable="false" show-icon
      :title="text('提交结果尚未确认，请先核查赛道提交记录。', 'Submission outcome is unconfirmed. Check track entries first.')">
      <el-button text @click="uncertain = false">{{ text('已核查记录，允许再次提交', 'I checked the entries; allow another submission') }}</el-button>
    </el-alert>
    <el-alert v-if="validationMessage" :title="validationMessage" type="error" :closable="false" show-icon class="validation-message" />
    <div class="head-row">
      <div v-if="track" class="track-banner">
        <b>{{ track.model_name }} · {{ track.gpu_type }}</b>
        <span v-if="track.gate_text" class="gate mono">{{ track.gate_text }}</span>
      </div>
      <span v-else />
      <el-select v-if="!resubmitOf && entries.length" v-model="fromId" filterable
        class="start-from" :placeholder="t('baselineHub.submit.startFrom')"
        @change="startFrom">
        <el-option v-for="e in entries" :key="e.id" :label="entryLabel(e)" :value="e.id" />
      </el-select>
    </div>
    <div v-if="copiedFrom" class="copied-from muted tiny">
      <el-icon><CopyDocument /></el-icon>
      {{ t('baselineHub.submit.copiedFrom') }}
      <router-link :to="`/baseline-hub/${copiedFrom.id}`" target="_blank" class="link">
        {{ copiedFrom.name }}</router-link>
    </div>

    <el-form label-position="top" :disabled="busy" @submit.prevent="submitWithValidation">
    <section v-if="canScan" data-field="bfcl" class="bfcl-scan">
      <el-checkbox v-model="form.scanEnabled">{{ t('baselineHub.bfcl.scan') }}</el-checkbox>
      <div v-if="form.scanEnabled" class="bfcl-inputs">
        <el-form-item :label="t('baselineHub.bfcl.min')"><el-input-number v-model="form.scanMin" :min="1" :max="128" :precision="0" /></el-form-item>
        <el-form-item :label="t('baselineHub.bfcl.max')"><el-input-number v-model="form.scanMax" :min="1" :max="128" :precision="0" /></el-form-item>
        <el-form-item :label="t('baselineHub.bfcl.points')"><el-input-number v-model="form.scanPoints" :min="2" :max="16" :precision="0" /></el-form-item>
        <p :class="scanPoints.length ? 'muted' : 'crossed-val'">{{ scanPoints.length ? scanPoints.join(' → ') : t('baselineHub.bfcl.scanInvalid') }}</p>
      </div>
      <p class="muted tiny">{{ t('baselineHub.bfcl.scanHint') }}</p>
    </section>
      <el-form-item v-if="track" :label="t('baselineHub.recipe.method')">
        <el-radio-group v-model="mode" :disabled="busy || recipeLocked">
          <el-radio-button value="command">{{ t('baselineHub.recipe.command') }}</el-radio-button>
          <el-radio-button value="recipe">{{ t('baselineHub.recipe.yaml') }}</el-radio-button>
        </el-radio-group>
        <div v-if="recipeLocked" class="muted tiny">{{ t('baselineHub.recipe.locked') }}</div>
      </el-form-item>
      <div class="grid-2">
        <el-form-item data-field="name" :error="validationTarget === 'name' ? validationMessage : ''" :label="t('baselineHub.submit.name')">
          <el-input v-model="form.name" placeholder="e.g. sglang cookbook" />
        </el-form-item>
        <el-form-item v-if="track && mode === 'command'" data-field="image" :error="validationTarget === 'image' ? validationMessage : ''">
          <template #label>
            <span>{{ t('baselineHub.submit.verifiedImage') }}</span>
            <InfoHint>{{ t('baselineHub.submit.verifiedHint') }}</InfoHint>
          </template>
          <el-select v-model="form.image" :placeholder="t('baselineHub.submit.pickImage')"
            style="width: 100%" @change="onUiEdit">
            <el-option v-for="i in track.images" :key="i.image"
              :label="i.label ? `${i.label} · ${i.image}` : i.image" :value="i.image" />
          </el-select>
          <div v-if="trackReport && !trackReport.image_verified" class="warn tiny">
            ⚠ {{ t('baselineHub.submit.notVerified') }}
            <template v-if="trackReport.image_suggestion">
              — <button type="button" class="link suggestion-button" @click="useSuggestedImage">{{
                t('baselineHub.submit.useSuggested', { image: trackReport.image_suggestion }) }}</button>
            </template>
          </div>
        </el-form-item>
        <el-form-item v-else-if="!track" data-field="image" :error="validationTarget === 'image' ? validationMessage : ''" :label="t('baselineHub.submit.dockerImage')">
          <el-input v-model="form.image" class="mono"
            placeholder="lmsysorg/sglang:v0.4.9" @input="onUiEdit" />
        </el-form-item>
      </div>
      <el-form-item v-if="!track" data-field="model_path" :error="validationTarget === 'model_path' ? validationMessage : ''" :label="t('baselineHub.submit.weightsPath')">
        <el-input v-model="form.model_path" class="mono"
          placeholder="/data/models/glm-5" @input="onUiEdit" />
      </el-form-item>

      <template v-if="mode === 'recipe'">
        <el-form-item data-field="recipe_text" :label="t('baselineHub.recipe.yaml')"
          :error="validationTarget === 'recipe_text' ? validationMessage : ''">
          <RecipeEditor v-model="form.recipe_text" :disabled="busy" />
        </el-form-item>
        <p v-if="copiedFrom || recipeLocked" class="muted tiny">{{ t('baselineHub.recipe.normalized') }}</p>
        <el-form-item v-if="!resubmitOf" data-field="recipe_source" :label="t('baselineHub.recipe.source')"
          :error="validationTarget === 'recipe_source' ? validationMessage : ''">
          <el-input v-model="form.recipe_source" :maxlength="255" placeholder="model/variant" />
          <div class="muted tiny">{{ t('baselineHub.recipe.sourceHint') }}</div>
        </el-form-item>
        <el-alert v-else :title="t('baselineHub.recipe.sourceEvolution')" type="info" :closable="false" />
        <details v-if="track" class="raw" :open="validationTarget === 'recipe_image'">
          <summary>{{ t('baselineHub.recipe.override') }}</summary>
          <el-form-item data-field="recipe_image" :label="t('baselineHub.submit.verifiedImage')"
            :error="validationTarget === 'recipe_image' ? validationMessage : ''">
            <el-select v-model="form.recipe_image" clearable :placeholder="t('baselineHub.recipe.useYamlImage')" style="width: 100%">
              <el-option v-for="i in track.images" :key="i.image" :value="i.image"
                :label="i.label ? `${i.label} · ${i.image}` : i.image" />
            </el-select>
            <p class="muted tiny">{{ t('baselineHub.recipe.overrideHint') }}</p>
          </el-form-item>
        </details>
      </template>
      <el-form-item v-if="mode === 'command'" data-field="command">
        <template #label>
          <span>{{ t('baselineHub.submit.wholeCommand') }}</span>
          <span v-if="parsing" class="muted tiny compiling">
            {{ t('baselineHub.submit.compiling') }}</span>
          <InfoHint :width="420">{{ t('baselineHub.submit.commandHint') }}</InfoHint>
        </template>
        <el-input v-model="form.command" type="textarea" :rows="8" class="mono"
          placeholder="docker run -d --gpus all -v /mnt/models/x:/model … image sglang serve --tp 2 …"
          @input="onCommandInput" @focus="commandFocused = true" @blur="onCommandBlur" />
        <div v-if="parseReport" class="parse-report">
          <div v-if="parseReport.platform_managed.length" class="muted tiny">
            {{ t('baselineHub.submit.dropped') }}
            <span class="mono">{{ parseReport.platform_managed.join('  ') }}</span>
          </div>
          <div v-if="parseReport.normalized.length" class="muted tiny">
            {{ t('baselineHub.submit.normalized') }}
            <span class="mono">{{ parseReport.normalized.join(', ') }}</span>
          </div>
          <div v-for="w in parseReport.warnings" :key="w" class="warn tiny">⚠ {{ w }}</div>
        </div>
      </el-form-item>

      <!-- What will run: the parsed config, and what the track fixes. -->
      <div class="summary">
        <div v-if="mode === 'command'" class="summary-row">
          <span class="summary-label muted">{{ t('baselineHub.submit.willRun') }}</span>
          <span>
            <ConfigChips v-if="parsedKeys.length" :config="parsedArgs" :keys="parsedKeys"
              :cards="cardsFromRows" />
            <span v-else class="muted">{{ t('baselineHub.submit.nothingParsed') }}</span>
            <span v-if="extrasLine" class="muted tiny">{{ extrasLine }}</span>
          </span>
        </div>
        <div v-if="track" class="summary-row">
          <span class="summary-label muted">{{ t('baselineHub.submit.fixedByTrack') }}</span>
          <span class="fixed-line">
            <span class="mono">{{ track.model_path }}</span>
            · {{ t('baselineHub.submit.servedAs') }}
            <span class="mono">{{ track.served_model_name }}</span>
            <template v-if="mode === 'command'">
              · {{ cardsFromRows }} × {{ track.gpu_type }}
              <template v-if="nodeCount > 1">({{ perNodeCards }} × {{ nodeCount }} {{ t('baselineHub.submit.nodes') }})</template>
            </template>
            <template v-else> · {{ track.gpu_type }}</template>
            <template v-if="track.precision"> · {{ track.precision }}</template>
            <template v-if="track.benchmark_slug"> · {{ t('baselineHub.detail.benchmark') }}
              <span class="mono">{{ track.benchmark_slug }}</span></template>
          </span>
        </div>
        <p v-if="mode === 'recipe'" class="muted tiny">{{ t('baselineHub.recipe.resources') }} {{ t('baselineHub.recipe.servedHint') }}</p>
        <div v-for="r in mode === 'command' ? trackReport?.replaced ?? [] : []" :key="r" class="muted tiny replaced">
          ↺ {{ r }}
        </div>
      </div>

      <!-- The one setting an entrant on a contest track has to supply. -->
      <el-form-item v-if="contestBoard && !hasSavedToken">
        <template #label>
          <span>{{ t('baselineHub.submit.contestToken') }}</span>
          <InfoHint :width="380">{{ t('baselineHub.submit.contestTokenHint',
            { id: contestBoard }) }}</InfoHint>
        </template>
        <el-input v-model="form.contest_api_token" type="password" show-password
          autocomplete="off" :placeholder="t('baselineHub.submit.contestTokenBlank')" />
        <el-checkbox v-if="form.contest_api_token.trim()" v-model="form.remember_contest_token">
          {{ t('baselineHub.submit.rememberToken') }}
        </el-checkbox>
      </el-form-item>

      <el-collapse v-model="advanced" class="advanced">
        <el-collapse-item v-if="mode === 'command'" name="launch">
          <template #title><span>{{ t('baselineHub.submit.launchGroup') }}</span><span v-if="groupCounts.launch" class="group-count">{{ t('baselineHub.submit.configuredCount', { n: groupCounts.launch }) }}</span></template>

          <div class="pane-head">
            <span class="section-label">{{ t('baselineHub.submit.launchParams') }}</span>
            <el-radio-group v-model="asJson" size="small">
              <el-radio-button :value="false">{{ t('baselineHub.submit.asRows') }}</el-radio-button>
              <el-radio-button :value="true">JSON</el-radio-button>
            </el-radio-group>
          </div>

          <template v-if="!asJson">
            <el-form-item>
              <template #label>
                <span>{{ t('baselineHub.submit.flags') }}</span>
                <InfoHint :width="380">{{ t('baselineHub.submit.flagsHint') }}</InfoHint>
              </template>
              <div v-for="(r, i) in argRows" :key="i" class="kv-row">
                <el-input v-model="r.key" class="mono key" placeholder="flag_name"
                  @input="onUiEdit" @blur="onArgKeyBlur(r)" />
                <el-switch v-if="r.mode === 'bool'" v-model="r.on" class="val-switch"
                  @change="onUiEdit" />
                <el-input v-else v-model="r.value" class="mono val" placeholder="value"
                  @input="onUiEdit" />
                <el-tooltip v-if="r.key.trim() && !isKnown(r.key)"
                  :content="t('baselineHub.submit.unknownFlag')">
                  <span class="unknown-badge">?</span>
                </el-tooltip>
                <span v-else class="badge-spacer" />
                <el-button text class="row-remove" :title="t('baselineHub.submit.remove')" :aria-label="t('baselineHub.submit.remove')"
                  @click="argRows.splice(i, 1); onUiEdit()">−</el-button>
              </div>
              <el-button size="small"
                @click="argRows.push({ key: '', mode: 'text', value: '', on: true })">
                {{ t('baselineHub.submit.addParam') }}
              </el-button>
            </el-form-item>

            <div class="grid-2">
              <el-form-item :label="t('baselineHub.submit.envVars')">
                <div v-for="(r, i) in envRows" :key="i" class="kv-row">
                  <el-input v-model="r.key" class="mono key" placeholder="NAME" @input="onUiEdit" />
                  <el-input v-model="r.value" class="mono val" placeholder="value"
                    @input="onUiEdit" />
                  <el-button text class="row-remove" :title="t('baselineHub.submit.remove')" :aria-label="t('baselineHub.submit.remove')"
                    @click="envRows.splice(i, 1); onUiEdit()">−</el-button>
                </div>
                <el-button size="small" @click="envRows.push({ key: '', value: '' })">
                  {{ t('baselineHub.submit.addEnv') }}
                </el-button>
              </el-form-item>
              <el-form-item :label="t('baselineHub.submit.volumes')">
                <div v-for="(r, i) in volRows" :key="i" class="kv-row">
                  <el-input v-model="r.host" class="mono key" placeholder="/host/path"
                    @input="onUiEdit" />
                  <span class="arrow">→</span>
                  <el-input v-model="r.target" class="mono val" placeholder="/container/path"
                    @input="onUiEdit" />
                  <el-button text class="row-remove" :title="t('baselineHub.submit.remove')" :aria-label="t('baselineHub.submit.remove')"
                    @click="volRows.splice(i, 1); onUiEdit()">−</el-button>
                </div>
                <el-button size="small" @click="volRows.push({ host: '', target: '' })">
                  {{ t('baselineHub.submit.addVolume') }}
                </el-button>
              </el-form-item>
            </div>
          </template>

          <template v-else>
            <el-form-item data-field="args" :error="validationTarget === 'args' ? validationMessage : ''">
              <template #label>
                <span>{{ t('baselineHub.submit.argsJson') }}</span>
                <span v-if="jsonBad.args" class="warn tiny bad-note">
                  {{ t('baselineHub.submit.badJson') }}</span>
              </template>
              <el-input v-model="form.argsText" type="textarea" :rows="6" class="mono"
                :class="jsonBad.args ? 'json-bad' : ''" @input="onArgsText"
                @focus="focusedPane = 'args'" @blur="onPaneBlur('args')" />
            </el-form-item>
            <div class="grid-2">
              <el-form-item data-field="env" :error="validationTarget === 'env' ? validationMessage : ''">
                <template #label>
                  <span>{{ t('baselineHub.submit.envJson') }}</span>
                  <span v-if="jsonBad.env" class="warn tiny bad-note">
                    {{ t('baselineHub.submit.badJsonShort') }}</span>
                </template>
                <el-input v-model="form.envText" type="textarea" :rows="3" class="mono"
                  :class="jsonBad.env ? 'json-bad' : ''" placeholder='{"SGLANG_XXX": "1"}'
                  @input="onEnvText" @focus="focusedPane = 'env'" @blur="onPaneBlur('env')" />
              </el-form-item>
              <el-form-item data-field="vols" :error="validationTarget === 'vols' ? validationMessage : ''">
                <template #label>
                  <span>{{ t('baselineHub.submit.volumesJson') }}</span>
                  <span v-if="jsonBad.vols" class="warn tiny bad-note">
                    {{ t('baselineHub.submit.badJsonShort') }}</span>
                </template>
                <el-input v-model="form.volumesText" type="textarea" :rows="3" class="mono"
                  :class="jsonBad.vols ? 'json-bad' : ''"
                  placeholder='{"/data/moe-config": "/config:ro"}' @input="onVolumesText"
                  @focus="focusedPane = 'vols'" @blur="onPaneBlur('vols')" />
              </el-form-item>
            </div>
          </template>

        </el-collapse-item>
        <el-collapse-item v-if="mode === 'command'" name="placement" data-field="placement">
          <template #title><span>{{ t('baselineHub.submit.placement') }}</span><span v-if="groupCounts.placement" class="group-count">{{ t('baselineHub.submit.configuredCount', { n: groupCounts.placement }) }}</span></template>
          <template v-if="!track">
            <div class="grid-3">
              <el-form-item :label="t('baselineHub.submit.engine')">
                <el-select v-model="form.engine" style="width: 100%" :disabled="!!resubmitOf"
                  @change="onUiEdit">
                  <el-option value="sglang" label="sglang" />
                  <el-option value="vllm" label="vllm" />
                </el-select>
              </el-form-item>
              <el-form-item :label="t('baselineHub.submit.servedModel')">
                <el-input v-model="form.served_model_name" placeholder="e.g. glm-5"
                  :disabled="!!resubmitOf" @input="onUiEdit" />
              </el-form-item>
              <el-form-item :label="t('baselineHub.submit.precisionOptional')">
                <el-input v-model="form.precision" placeholder="fp8, awq-int4, …" />
              </el-form-item>
            </div>
            <div class="grid-2">
              <el-form-item>
                <template #label>
                  <span>{{ t('baselineHub.submit.gpuType') }}</span>
                  <InfoHint>{{ t('baselineHub.submit.gpuTypeHint') }}</InfoHint>
                </template>
                <el-select v-model="form.gpu_type" clearable
                  :placeholder="t('baselineHub.submit.anyCard')" style="width: 100%">
                  <el-option v-for="g in gpuTypes" :key="g" :label="g" :value="g" />
                </el-select>
              </el-form-item>
              <el-form-item data-field="gpu" :error="validationTarget === 'gpu' ? validationMessage : ''">
                <template #label>
                  <span>{{ nodeCount > 1
                    ? t('baselineHub.submit.gpuCountPerNode')
                    : t('baselineHub.submit.gpuCount') }}</span>
                  <InfoHint>{{ nodeCount > 1
                    ? t('baselineHub.submit.gpuCountPerNodeHint')
                    : t('baselineHub.submit.gpuCountHint') }}</InfoHint>
                </template>
                <el-input-number v-model="form.gpu_count" :min="1" :max="16"
                  style="width: 100%" />
              </el-form-item>
            </div>
          </template>
          <div class="grid-2">
            <el-form-item>
              <template #label>
                <span>{{ t('baselineHub.submit.servicePort') }}</span>
                <InfoHint>{{ t('baselineHub.submit.servicePortHint') }}</InfoHint>
              </template>
              <el-input-number v-model="form.service_port" :min="1024" :max="65535"
                :controls="false" style="width: 100%" @change="onUiEdit" />
            </el-form-item>
            <el-form-item v-if="supportsNodes" data-field="nodes" :error="validationTarget === 'nodes' ? validationMessage : ''">
              <template #label>
                <span>{{ t('baselineHub.submit.nodes') }}</span>
                <InfoHint>{{ t('baselineHub.submit.nodesHint') }}</InfoHint>
              </template>
              <el-input-number v-model="form.machine_count" :min="1" :max="16"
                style="width: 100%" />
              <div v-if="nodesBad" class="warn tiny">{{ t('baselineHub.submit.nodesBad') }}</div>
              <div v-else-if="nodeCount > 1" class="muted tiny">
                {{ t('baselineHub.submit.perNodeCards', { n: perNodeCards }) }}
              </div>
            </el-form-item>
          </div>
          <el-form-item>
            <el-checkbox v-model="form.share_machine">
              {{ t('baselineHub.submit.allowSharing') }}
              <span class="muted tiny">{{ t('baselineHub.submit.allowSharingNote') }}</span>
            </el-checkbox>
          </el-form-item>

        </el-collapse-item>
        <el-collapse-item v-if="!track" name="measurement" data-field="measurement">
          <template #title><span>{{ t('baselineHub.submit.measurement') }}</span><span v-if="groupCounts.measurement" class="group-count">{{ t('baselineHub.submit.configuredCount', { n: groupCounts.measurement }) }}</span></template>
            <div class="grid-3">
              <el-form-item>
                <template #label>
                  <span>{{ t('baselineHub.submit.benchmark') }}</span>
                  <InfoHint>{{ t('baselineHub.submit.benchmarkHint') }}</InfoHint>
                </template>
                <el-input v-model="form.benchmark_slug" class="mono"
                  placeholder="(platform default)" />
              </el-form-item>
              <el-form-item>
                <template #label>
                  <span>{{ t('baselineHub.submit.rankingMetric') }}</span>
                  <InfoHint :width="360">{{ t('baselineHub.submit.rankingMetricHint') }}</InfoHint>
                </template>
                <el-input v-model="form.target_metric" class="mono"
                  placeholder="(benchmark score)" />
              </el-form-item>
              <el-form-item :label="t('baselineHub.submit.maxRunMinutes')">
                <el-input-number v-model="form.max_run_minutes" :min="5" :max="1440"
                  style="width: 100%" />
              </el-form-item>
            </div>
        </el-collapse-item>
        <el-collapse-item name="publishing" data-field="publishing">
          <template #title><span>{{ t('baselineHub.submit.publishingGroup') }}</span><span v-if="groupCounts.publishing" class="group-count">{{ t('baselineHub.submit.configuredCount', { n: groupCounts.publishing }) }}</span></template>
      <div v-if="track" class="baseline-flag">
        <el-checkbox v-model="form.is_baseline">{{ t('baselineHub.submit.isBaseline') }}</el-checkbox>
        <InfoHint :width="360">{{ t('baselineHub.submit.isBaselineHint') }}</InfoHint>
      </div>

          <template v-if="track">
            <el-form-item>
              <template #label>
                <span>{{ t('baselineHub.submit.contributor') }}</span>
                <InfoHint :width="380">{{ t('baselineHub.submit.contributorHint') }}</InfoHint>
              </template>
              <el-input v-model="form.contributor" maxlength="255"
                :placeholder="publishedAs" />
              <el-checkbox v-if="form.contributor.trim()" v-model="form.remember_contributor">
                {{ t('baselineHub.submit.rememberContributor') }}
              </el-checkbox>
            </el-form-item>
          </template>
          <el-form-item v-if="contestBoard && hasSavedToken">
            <template #label>
              <span>{{ t('baselineHub.submit.contestToken') }}</span>
              <InfoHint :width="380">{{ t('baselineHub.submit.contestTokenHint',
                { id: contestBoard }) }}</InfoHint>
            </template>
            <el-input v-model="form.contest_api_token" type="password" show-password
              autocomplete="off" :placeholder="t('baselineHub.submit.contestTokenSaved')" />
            <el-checkbox v-if="form.contest_api_token.trim()" v-model="form.remember_contest_token">
              {{ t('baselineHub.submit.rememberToken') }}
            </el-checkbox>
          </el-form-item>
          <el-form-item :label="t('baselineHub.submit.notes')">
            <el-input v-model="form.notes" :placeholder="t('baselineHub.submit.notesPlaceholder')" />
          </el-form-item>
        </el-collapse-item>
      </el-collapse>
    </el-form>
    </div>

    <template #footer>
      <div class="submit-footer">
      <span v-if="mode === 'command'" class="submit-summary">{{ cardsFromRows }} × {{ track?.gpu_type || form.gpu_type || 'GPU' }}</span>
      <span v-else class="submit-summary">{{ t('baselineHub.recipe.yaml') }} · {{ track?.gpu_type || 'GPU' }}</span>
      <el-button v-if="dirty" text :disabled="busy || uncertain" @click="discardAndClose">{{ text('放弃草稿', 'Discard draft') }}</el-button>
      <el-button :disabled="busy" @click="requestClose()">{{ t('common.close') }}</el-button>
      <el-button type="primary" :loading="busy" :disabled="uncertain" @click="submitWithValidation">
        {{ resubmitOf ? t('baselineHub.submit.submitAsVersion', { n: resubmitOf.version + 1 })
          : track ? t('baselineHub.enterTrack') : t('baselineHub.submit.submit') }}
      </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.bfcl-scan {
  padding: 12px 16px;
  margin-bottom: 16px;
  border: 1px solid var(--el-border-color);
  border-radius: 6px;
}
.bfcl-inputs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 20px;
}
.bfcl-inputs > p { flex-basis: 100%; margin-top: 0; }

.suggestion-button { border: 0; background: none; padding: 0; font: inherit; color: var(--el-color-primary); cursor: pointer; }
.group-count { color: var(--autotune-muted); font-size: 13px; font-weight: 400; margin-left: 12px; }
.validation-message { margin-bottom: 16px; }
.submission-content { min-width: 0; }
.submission-content :deep(input), .submission-content :deep(textarea) { scroll-margin-block: 12px; }

.submit-summary { margin-right: auto; color: var(--autotune-muted); font-size: 13px; }
.submit-footer { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.head-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 10px;
}
.track-banner {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.gate {
  padding: 2px 8px;
  border-radius: 4px;
  background: var(--el-color-primary-light-9, #ecf5ff);
  color: var(--el-color-primary);
  font-weight: 600;
}
.start-from {
  width: 280px;
  flex: none;
}
.copied-from {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: -4px 0 10px;
}
.summary {
  margin: -4px 0 16px;
  padding: 8px 12px;
  border-radius: 6px;
  background: var(--el-fill-color-light, #f5f7fa);
  font-size: 13px;
}
.summary-row {
  display: grid;
  grid-template-columns: 130px 1fr;
  gap: 12px;
  align-items: baseline;
  padding: 3px 0;
}
.summary-label {
  font-size: 12px;
}
.fixed-line {
  word-break: break-all;
}
.replaced {
  padding-left: 142px;
}
.advanced {
  margin-top: 4px;
}
.advanced-note {
  margin-left: 10px;
}
.pane-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}
.section-label {
  margin: 6px 0 8px;
  font-size: 12px;
  font-weight: 600;

  color: var(--autotune-muted, #909399);
}
.baseline-flag {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 8px;
}
.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
}
.grid-3 {
  display: grid;
  grid-template-columns: 1fr 1fr 1fr;
  gap: 16px;
}
@media (max-width: 760px) {
  .grid-2,
  .grid-3 {
    grid-template-columns: 1fr;
  }
  .head-row { flex-wrap: wrap; }
  .start-from { width: 100%; }
  .summary-row { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .replaced { padding-left: 0; }
  .kv-row .el-input { min-width: 0; }
  .submit-summary { flex-basis: 100%; text-align: left; }

}
.kv-row {
  display: flex;
  gap: 6px;
  width: 100%;
  margin-bottom: 6px;
  align-items: center;
}
.kv-row .key {
  flex: 1.2;
}
.kv-row .val {
  flex: 1;
}
.kv-row .arrow {
  color: var(--autotune-muted, #909399);
}
.kv-row .val-switch {
  flex: 1;
}
.kv-row .row-remove {
  padding: 2px 6px;
  font-size: 16px;
  font-weight: 700;
  color: var(--autotune-muted, #909399);
}
.kv-row .row-remove:hover {
  color: var(--el-color-danger);
}
.unknown-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex: none;
  border-radius: 50%;
  background: var(--el-color-warning-light-8, #f8e3c5);
  color: var(--el-color-warning);
  font-size: 12px;
  font-weight: 700;
  cursor: help;
}
.badge-spacer {
  width: 18px;
  flex: none;
}
.parse-report {
  margin-top: 6px;
  width: 100%;
}
.warn {
  color: var(--el-color-warning);
}
.bad-note {
  margin-left: 8px;
}
.compiling {
  margin-left: 8px;
}
:deep(.json-bad .el-textarea__inner) {
  box-shadow: 0 0 0 1px var(--el-color-danger) inset;
}
.tiny {
  font-size: 13px;
  margin-left: 6px;
}
.link {
  color: var(--el-color-primary);
  cursor: pointer;
}
</style>
