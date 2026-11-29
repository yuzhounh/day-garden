<script setup lang="ts">
import { computed } from 'vue'
import type { SeasonBloom } from '../types'

const props = defineProps<{ bloom: SeasonBloom; thumbnail?: boolean }>()
const plates = import.meta.glob<string>('../assets/blooms/**/*.webp', {
  eager: true,
  query: '?url&no-inline',
  import: 'default',
})
const src = computed(() => plates[`../assets/blooms/${props.thumbnail ? 'thumb/' : ''}${props.bloom.name}.webp`])
</script>

<template>
  <img v-if="src" :src="src" class="botanical-art" width="368" height="368" alt="" decoding="async" :loading="thumbnail ? 'lazy' : undefined" />
  <span v-else class="botanical-art" aria-hidden="true">{{ bloom.icon }}</span>
</template>
