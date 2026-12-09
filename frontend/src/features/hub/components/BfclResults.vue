<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '@/plugins/api'
import type { BFCLLevel } from '../types'
const props = defineProps<{
  levels: BFCLLevel[]
  concurrency?: number | null
  complete?: boolean | null
  canceled?: boolean | null
  completed?: number | null
  planned?: number | null
  stopReason?: string
  ttftStatistic?: string
}>()
const { t, locale } = useI18n()
const text = (zh: string, en: string) => locale.value === 'zh' ? zh : en
const state = computed(() => props.canceled ? text('已取消，不参与排名', 'Canceled and unranked')
  : props.complete === false ? text('扫描未完成，已达标的点仍可参与排名', 'Partial scan. Eligible points can still rank.') : '')
const ttft = computed(() => props.ttftStatistic ?? 'p90')
const percentFormat = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 4 })
function metric(level: BFCLLevel, key: string, percent = false) {
  const value = level.metrics[key]
  return typeof value === 'number' && Number.isFinite(value)
    ? percent ? percentFormat.format(value) : value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : '—'
}
</script>

<template>
  <section v-if="levels.length || state || stopReason || completed != null || planned != null" class="bfcl-results">
    <p><b>{{ t('baselineHub.bfcl.results') }}</b>
      <span v-if="completed != null || planned != null"> · {{ completed ?? '—' }}/{{ planned ?? '—' }} {{ text('点已完成', 'points completed') }}</span>
    </p>
    <p v-if="state || stopReason" class="muted">{{ state }}<template v-if="stopReason"> · {{ stopReason }}</template></p>
    <el-table v-if="levels.length" :data="levels" size="small">
      <el-table-column :label="t('baselineHub.bfcl.caseConcurrency')" min-width="115">
        <template #default="{ row }">{{ row.concurrency }}<strong v-if="row.concurrency === concurrency"> ★</strong></template>
      </el-table-column>
      <el-table-column :label="t('baselineHub.bfcl.rawTpm')" min-width="105"><template #default="{ row }">{{ metric(row, 'total_tpm') }}</template></el-table-column>
      <el-table-column label="TPM@8" min-width="100"><template #default="{ row }">{{ metric(row, 'total_tpm_card_norm') }}</template></el-table-column>
      <el-table-column :label="text('准确率', 'Accuracy')" min-width="90"><template #default="{ row }">{{ metric(row, 'accuracy', true) }}</template></el-table-column>
      <el-table-column :label="`TTFT ${ttft} (ms)`" min-width="115"><template #default="{ row }">{{ metric(row, `ttft_${ttft}_ms`) }}</template></el-table-column>
      <el-table-column :label="t('baselineHub.board.perRequest')" min-width="140"><template #default="{ row }">{{ metric(row, 'request_output_tps') }}</template></el-table-column>
      <el-table-column :label="t('baselineHub.bfcl.uptime')" min-width="90"><template #default="{ row }">{{ metric(row, 'uptime', true) }}</template></el-table-column>
      <el-table-column :label="text('状态 / 原因', 'Status / reason')" min-width="200">
        <template #default="{ row }">{{ row.error || (row.metrics.valid === 1 ? text('有效', 'Valid') : text('无有效结果', 'No valid result')) }}<template v-if="row.metrics.eligible === 0"> · {{ text('测量时未达标', 'Ineligible at measurement time') }}</template></template>
      </el-table-column>
    </el-table>
    <p v-if="levels.length" class="muted tiny">★ {{ text('上游报告采用的代表点；能否排名以上游判定为准。', 'Representative point reported upstream; ranking follows upstream verdict.') }}</p>
  </section>
</template>
