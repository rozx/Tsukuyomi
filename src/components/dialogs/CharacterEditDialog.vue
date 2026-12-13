<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { ref, computed, watch } from 'vue';
import Button from 'primevue/button';
import InputText from 'primevue/inputtext';
import Textarea from 'primevue/textarea';
import SelectButton from 'primevue/selectbutton';
import TranslatableInput from 'src/components/translation/TranslatableInput.vue';
import AppMessage from 'src/components/common/AppMessage.vue';
import AdaptiveDialog from 'src/components/layout/AdaptiveDialog.vue';
import DialogFormField from './DialogFormField.vue';
import type { EntityDialogProps, EntityDialogEmits, EntityNameForm } from './entity-dialog-types';
import { getNameTranslation } from 'src/services/localization/selection';
import { useLanguageEditGuard } from 'src/composables/translation/useLanguageEditGuard';
import type { CharacterSetting, Alias } from 'src/models/novel';

const { t } = useI18n();

interface CharacterForm extends EntityNameForm {
  sex?: 'male' | 'female' | 'other' | undefined;
  speakingStyle: string;
  aliases: Array<{ id?: string; name: string; translation: string }>;
}
const props = defineProps<EntityDialogProps & { character?: CharacterSetting | null }>();
const emit = defineEmits<EntityDialogEmits<CharacterForm>>();

const { languageChanged, languageChangedMessage, captureLanguage } = useLanguageEditGuard(
  () => props.targetLanguage ?? 'zh-CN',
);

// 表单数据
const formData = ref({
  name: '',
  sex: undefined as 'male' | 'female' | 'other' | undefined,
  description: '',
  speakingStyle: '',
  translation: '',
  aliases: [] as Array<{ id?: string; name: string; translation: string }>,
});

const sexOptions = computed(() => [
  { label: t('entityUi.unknown'), value: undefined },
  { label: t('entityUi.male'), value: 'male' },
  { label: t('entityUi.female'), value: 'female' },
  { label: t('entityUi.other'), value: 'other' },
]);

// 表单禁用状态（加载中时禁用所有输入控件）
const isFormDisabled = computed(() => !!props.loading);

// 监听 visible 和 character 变化以重置/初始化表单
watch(
  [() => props.visible, () => props.character],
  ([visible, character], previous) => {
    if (visible) {
      if (previous?.[0] !== true) captureLanguage();
      else if (languageChanged.value) return;
      if (character) {
        // 编辑模式：使用传入的角色数据
        formData.value = {
          name: character.name,
          sex: character.sex,
          description: character.description || '',
          speakingStyle: character.speakingStyle || '',
          translation:
            getNameTranslation(character, props.targetLanguage ?? 'zh-CN')?.translation ?? '',
          aliases: character.aliases.map((a: Alias) => ({
            ...(a.id ? { id: a.id } : {}),
            name: a.name,
            translation: getNameTranslation(a, props.targetLanguage ?? 'zh-CN')?.translation ?? '',
          })),
        };
      } else {
        // 添加模式：重置表单
        formData.value = {
          name: '',
          sex: undefined,
          description: '',
          speakingStyle: '',
          translation: '',
          aliases: [],
        };
      }
    }
  },
  { immediate: true },
);

const handleSave = () => {
  if (languageChanged.value) return;
  emit('save', {
    name: formData.value.name,
    sex: formData.value.sex,
    description: formData.value.description,
    speakingStyle: formData.value.speakingStyle,
    translation: formData.value.translation,
    aliases: formData.value.aliases,
  });
};

const handleClose = () => {
  emit('update:visible', false);
};

// 添加别名
const addAlias = () => {
  formData.value.aliases.push({ name: '', translation: '' });
};

// 删除别名
const removeAlias = (index: number) => {
  formData.value.aliases.splice(index, 1);
};
</script>

<template>
  <AdaptiveDialog
    :visible="visible"
    :header="character ? t('entityUi.editCharacter') : t('entityUi.addCharacter')"
    desktop-width="40rem"
    :eyebrow="t('entityUi.character')"
    :closable="!loading"
    :dismissable-mask="!loading"
    :close-on-escape="!loading"
    @update:visible="(val) => emit('update:visible', val)"
  >
    <div class="ef-form">
      <AppMessage
        v-if="languageChanged"
        severity="warn"
        :message="languageChangedMessage"
        :closable="false"
      />
      <DialogFormField
        :label="t('entityUi.characterName')"
        required
        :hint="t('entityUi.nameTranslationHint')"
      >
        <TranslatableInput
          v-model="formData.name"
          :placeholder="t('entityUi.characterPlaceholder')"
          type="input"
          :apply-translation-to-input="false"
          :disabled="isFormDisabled"
          @translation-applied="
            (translation) => {
              formData.translation = translation;
            }
          "
        />
      </DialogFormField>

      <DialogFormField :label="t('entityUi.sex')">
        <SelectButton
          v-model="formData.sex"
          :options="sexOptions"
          optionLabel="label"
          optionValue="value"
          class="w-full"
          :disabled="isFormDisabled"
        />
      </DialogFormField>

      <DialogFormField :label="t('entityUi.translation')" :hint="t('entityUi.translationAiHint')">
        <InputText
          v-model="formData.translation"
          :placeholder="t('entityUi.translationPlaceholder')"
          class="w-full"
          :disabled="isFormDisabled"
        />
      </DialogFormField>

      <DialogFormField :label="t('entityUi.aliases')" :hint="t('entityUi.aliasAiHint')">
        <template #action>
          <Button
            icon="pi pi-plus"
            :label="t('entityUi.addAlias')"
            class="p-button-text"
            size="small"
            @click="addAlias"
            :disabled="isFormDisabled"
          />
        </template>
        <div v-if="formData.aliases.length === 0" class="char-alias-empty">
          {{ t('entityUi.noAliases') }}
        </div>
        <div v-else class="space-y-2.5">
          <div
            v-for="(alias, index) in formData.aliases"
            :key="alias.id ?? index"
            class="ef-surface char-alias-card"
          >
            <div class="char-alias-fields">
              <div class="char-alias-field">
                <label class="char-alias-label">{{ t('entityUi.aliasName') }}</label>
                <TranslatableInput
                  v-model="alias.name"
                  :placeholder="t('entityUi.aliasPlaceholder')"
                  type="input"
                  :apply-translation-to-input="false"
                  :disabled="isFormDisabled"
                  @translation-applied="
                    (translation) => {
                      alias.translation = translation;
                    }
                  "
                />
              </div>
              <div class="char-alias-field">
                <label class="char-alias-label">{{ t('entityUi.aliasTranslation') }}</label>
                <InputText
                  v-model="alias.translation"
                  :placeholder="t('entityUi.aliasTranslationPlaceholder')"
                  class="w-full"
                  :disabled="isFormDisabled"
                />
              </div>
            </div>
            <Button
              icon="pi pi-trash"
              :aria-label="t('panelUi.delete')"
              class="p-button-text p-button-danger flex-shrink-0"
              size="small"
              @click="removeAlias(index)"
              :disabled="isFormDisabled"
            />
          </div>
        </div>
      </DialogFormField>

      <DialogFormField :label="t('entityUi.description')" :hint="t('entityUi.descriptionAiHint')">
        <Textarea
          v-model="formData.description"
          :placeholder="t('entityUi.descriptionPlaceholder')"
          :rows="3"
          class="w-full"
          :disabled="isFormDisabled"
        />
      </DialogFormField>

      <DialogFormField :label="t('entityUi.speakingStyle')" :hint="t('entityUi.speakingStyleHint')">
        <Textarea
          v-model="formData.speakingStyle"
          :placeholder="t('entityUi.speakingStylePlaceholder')"
          :rows="2"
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
          @click="handleClose"
          :disabled="loading"
        />
        <Button
          :label="t('entityUi.save')"
          icon="pi pi-check"
          size="small"
          class="p-button-primary"
          @click="handleSave"
          :loading="loading"
        />
      </div>
    </template>
  </AdaptiveDialog>
</template>

<style scoped src="./entity-dialog.css"></style>

<style scoped>
.char-alias-empty {
  padding: 0.7rem 0.9rem;
  border: 1px dashed var(--white-opacity-10);
  border-radius: 0.5rem;
  font-size: 0.75rem;
  color: var(--moon-50-opacity-45);
  text-align: center;
}

.char-alias-card {
  display: flex;
  align-items: flex-end;
  gap: 0.5rem;
  padding: 0.75rem;
}

.char-alias-fields {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.65rem;
}

.char-alias-field {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  min-width: 0;
}

.char-alias-label {
  font-size: 0.75rem;
  color: var(--moon-50-opacity-60);
}

@media (max-width: 640px) {
  .char-alias-fields {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
