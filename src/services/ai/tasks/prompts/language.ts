import { agentText } from 'src/i18n/translate';
import type { AppLocale } from 'src/models/locale';
/** 按回复语言选择人格：简繁回复使用月詠人格，英文回复保持中性专业表达。 */
export function assistantPersona(uiLocale: AppLocale): string {
  return agentText(uiLocale === 'en-US' ? 'aiAssistant.personaNeutral' : 'aiAssistant.persona');
}
