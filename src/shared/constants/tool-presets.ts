// 工具与技能的分组和预设。预设 = 一份「组 → 呈现方式」的映射,会话选一个(tools.preset)。
// control 组恒内联、internal 组恒不可见,预设表里不列、也不能覆盖。

export type GroupMode = 'inline' | 'listed' | 'off';

export const TOOL_GROUPS = [
  'control',
  'core',
  'documents',
  'voice',
  'general',
] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number] | 'internal';

export const DEFAULT_SKILL_GROUP = 'general';

const PRESET_TABLE: Record<
  string,
  Record<(typeof TOOL_GROUPS)[number], GroupMode>
> = {
  coding: {
    control: 'inline',
    core: 'inline',
    documents: 'listed',
    voice: 'listed',
    general: 'listed',
  },
  documents: {
    control: 'inline',
    core: 'inline',
    documents: 'inline',
    voice: 'listed',
    general: 'listed',
  },
  all: {
    control: 'inline',
    core: 'inline',
    documents: 'inline',
    voice: 'inline',
    general: 'inline',
  },
  minimal: {
    control: 'inline',
    core: 'inline',
    documents: 'off',
    voice: 'off',
    general: 'off',
  },
};

export type ToolPreset = keyof typeof PRESET_TABLE;
export const TOOL_PRESET_NAMES = Object.keys(PRESET_TABLE) as ToolPreset[];
export const DEFAULT_TOOL_PRESET: ToolPreset = 'coding';

/** 未知预设名回落到默认预设。 */
export function resolveToolPreset(name?: string | null): ToolPreset {
  return name && name in PRESET_TABLE
    ? (name as ToolPreset)
    : DEFAULT_TOOL_PRESET;
}

/** 组在该预设下的呈现方式;未登记的组按只列目录处理,免得写错组名就静默消失。 */
export function groupMode(preset: ToolPreset, group: string): GroupMode {
  if (group === 'internal') return 'off';
  return (
    PRESET_TABLE[preset][group as (typeof TOOL_GROUPS)[number]] ?? 'listed'
  );
}
