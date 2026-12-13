<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { computed, ref, watch } from 'vue';
import Button from 'primevue/button';
import InputText from 'primevue/inputtext';
import Textarea from 'primevue/textarea';
import AppMessage from 'src/components/common/AppMessage.vue';
import TranslatableInput from 'src/components/translation/TranslatableInput.vue';
import AdaptiveDialog from 'src/components/layout/AdaptiveDialog.vue';
import DialogFormField from './DialogFormField.vue';
import type { EntityDialogProps, EntityDialogEmits, EntityNameForm } from './entity-dialog-types';
import { getNameTranslation } from 'src/services/localization/selection';
import { useLanguageEditGuard } from 'src/composables/translation/useLanguageEditGuard';
import type { Terminology } from 'src/models/novel';

const { t } = useI18n();

const props = defineProps<
  EntityDialogProps & { term?: Terminology | null; mode: 'add' | 'edit' }
>();
const emit = defineEmits<EntityDialogEmits<EntityNameForm>>();

const { languageChanged, languageChangedMessage, captureLanguage } = useLanguageEditGuard(
  () => props.targetLanguage ?? 'zh-CN',
);

const formData = ref({
  name: '',
  description: '',
  translation: '',
});

const isFormDisabled = computed(() => !!props.loading);

// Reset form when dialog opens or term changes
watch(
  () => props.visible,
  (newVal) => {
    if (newVal) {
      captureLanguage();
      if (props.mode === 'edit' && props.term) {
        formData.value = {
          name: props.term.name,
          description: props.term.description || '',
          translation:
            getNameTranslation(props.term, props.targetLanguage ?? 'zh-CN')?.translation ?? '',
        };
      } else {
        formData.value = {
          name: '',
          description: '',
          translation: '',
        };
      }
    }
  },
);

// Also watch term prop in case it changes while dialog is open (less likely but good practice)
watch(
  () => props.term,
  (newTerm) => {
    if (props.visible && props.mode === 'edit' && newTerm && !languageChanged.value) {
      formData.value = {
        name: newTerm.name,
        description: newTerm.description || '',
        translation:
          getNameTranslation(newTerm, props.targetLanguage ?? 'zh-CN')?.translation ?? '',
      };
    }
  },
);

const handleNameUpdate = (value: string) => {
  formData.value.name = value;
};

const handleTranslationApplied = (result: string) => {
  formData.value.translation = result;
};

const handleSave = () => {
  if (languageChanged.value) return;
  // 验证必填字段
  const trimmedName = formData.value.name.trim();
  if (!trimmedName) {
    // 名称不能为空，但这里不显示错误，由父组件处理
    return;
  }

  emit('save', {
    name: trimmedName,
    translation: formData.value.translation.trim(),
    description: formData.value.description.trim(),
  });
};

const handleClose = () => {
  emit('update:visible', false);
};
</script>

<template>
  <AdaptiveDialog
    :visible="visible"
    :header="mode === 'add' ? t('entityUi.addTerm') : t('entityUi.editTerm')"
    desktop-width="40rem"
    :eyebrow="t('entityUi.term')"
    :closable="!loading"
    :dismissable-mask="!loading"
    :close-on-escape="!loading"
    @update:visible="emit('update:visible', $event)"
  >
    <div class="ef-form">
      <AppMessage
        v-if="languageChanged"
        severity="warn"
        :message="languageChangedMessage"
        :closable="false"
      />
      <DialogFormField
        :label="t('entityUi.termName')"
        required
        :hint="t('entityUi.nameTranslationHint')"
      >
        <TranslatableInput
          v-model="formData.name"
          :placeholder="t('entityUi.termPlaceholder')"
          :apply-translation-to-input="false"
          :disabled="isFormDisabled"
          @update:model-value="handleNameUpdate"
          @translation-applied="handleTranslationApplied"
        />
      </DialogFormField>

      <DialogFormField :label="t('entityUi.translation')" :hint="t('entityUi.termAiHint')">
        <InputText
          v-model="formData.translation"
          :placeholder="t('entityUi.translationPlaceholder')"
          class="w-full"
          :disabled="isFormDisabled"
        />
      </DialogFormField>

      <DialogFormField :label="t('entityUi.description')" :hint="t('entityUi.termDescriptionHint')">
        <Textarea
          v-model="formData.description"
          :placeholder="t('entityUi.descriptionPlaceholder')"
          :rows="4"
          class="w-full"
          :disabled="isFormDisabled"
        />
      </DialogFormField>
    </div>

    <template #footer>
      <div class="ef-footer">
        <Button
          :label="t('entityUi.cancel')"
          icon="pi pi-times"
          size="small"
          class="p-button-text"
          :disabled="loading"
          @click="handleClose"
        />
        <Button
          :label="t('entityUi.save')"
          icon="pi pi-check"
          size="small"
          class="p-button-primary"
          :loading="loading"
          :disabled="loading || !formData.name.trim()"
          @click="handleSave"
        />
      </div>
    </template>
  </AdaptiveDialog>
</template>

<style scoped src="./entity-dialog.css"></style>
