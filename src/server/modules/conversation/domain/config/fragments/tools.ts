import type { JSONSchemaType } from 'ajv';
import type { ConfigFragment } from '../config-fragment';
import {
  DEFAULT_TOOL_PRESET,
  TOOL_PRESET_NAMES,
  type ToolPreset,
} from '@/shared/constants';

// 工具与技能预设（会话级）：决定哪些组内联进固定段、哪些只列目录、哪些关闭。
export interface ToolsConfig {
  preset?: ToolPreset;
}

export const TOOLS_FRAGMENT: ConfigFragment<'tools', ToolsConfig> = {
  key: 'tools',
  schema: {
    type: 'object',
    nullable: true,
    default: {},
    title: 'Tools',
    description:
      '工具与技能预设：控制面与编码核心恒内联；其余各组按预设内联、只列目录或关闭',
    properties: {
      preset: {
        type: 'string',
        enum: TOOL_PRESET_NAMES,
        default: DEFAULT_TOOL_PRESET,
        nullable: true,
        description:
          'coding（默认）：文档、语音各组只列目录；documents：文档组也内联；all：全部内联；minimal：只留控制面与编码核心',
      },
    },
    required: [],
  } as unknown as JSONSchemaType<unknown>,
};
