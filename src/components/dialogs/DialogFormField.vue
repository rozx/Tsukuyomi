<template>
  <div class="dff-field">
    <div v-if="$slots.action" class="dff-header-row">
      <label class="dff-label">
        <span>{{ label }}</span>
        <span v-if="required" class="dff-required" aria-hidden="true">*</span>
      </label>
      <slot name="action" />
    </div>
    <label v-else class="dff-label">
      <span>{{ label }}</span>
      <span v-if="required" class="dff-required" aria-hidden="true">*</span>
    </label>
    <slot />
    <p v-if="hint" class="dff-hint">{{ hint }}</p>
  </div>
</template>

<script setup lang="ts">
defineProps<{
  label: string;
  required?: boolean;
  hint?: string;
}>();
</script>

<style scoped>
.dff-field {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  min-width: 0;
}

.dff-header-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.dff-label {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--moon-50-opacity-85);
  margin: 0;
}

.dff-required {
  color: #f87171;
  font-weight: 600;
}

.dff-hint {
  font-size: 0.75rem;
  line-height: 1.45;
  color: var(--moon-50-opacity-55);
  margin: 0;
}
</style>
