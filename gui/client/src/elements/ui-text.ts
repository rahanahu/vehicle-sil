// Re-exports the single DOM-free UI label registry from `../index` so `@vehicle-sil/gui-client` and
// `@vehicle-sil/gui-client/elements` always share one reactive `setUiText` instance across bundles.
export { DEFAULT_UI_TEXT, onUiTextChange, setUiText, uiText } from '../index';
export type { UiTextDictionary, UiTextInput, UiTextKey, UiTextResolver } from '../index';
