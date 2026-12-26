export enum ToolIds {
  // 控制面：决定对话走向
  RESPONSE_USER = 'response_user',
  ASK_USER = 'ask_user',
  LOAD = 'load',
  CALL_SUBAGENTS = 'call_subagents',
  // 编码核心
  BASH = 'bash',
  TASKS = 'tasks',
  READ_FILE = 'read_file',
  WRITE_FILE = 'write_file',
  EDIT_FILE = 'edit_file',
  WEB_FETCH = 'web_fetch',
  LINKS_EXTRACT = 'links_extract',
  // 领域
  TEXT_TO_SPEECH = 'text_to_speech',
  SPEECH_TO_TEXT = 'speech_to_text',
  PDF_EXTRACT = 'pdf_extract',
  DOCUMENT_ARCHIVE = 'document_archive',
}

/** 历史日志里出现过的旧工具名：模型照着旧调用抄时仍能解析（执行入口归一一次）。 */
export const LEGACY_TOOL_NAMES: Readonly<Record<string, ToolIds>> = {
  file_edit: ToolIds.EDIT_FILE,
};

export const UNGROUPED_GROUP_NAME = 'Ungrouped';

// Workspace-local / user-local hidden folder for config, grants and caches.
export const LANGVIS_DIR = '.langvis';

export { DEFAULT_UPLOAD_CONFIG } from './upload';
export * from './terminal';
export * from './tool-presets';
export {
  TTS_VOICES,
  TTS_EMOTIONS,
  type TtsVoice,
  type TtsEmotion,
} from './tts';
