import { Inject, type OnApplicationBootstrap } from '@nestjs/common';
import { Role, type LlmMessage } from '@/shared/types/entities';
import {
  TTS_EMOTIONS,
  TTS_VOICES,
  groupMode,
  resolveToolPreset,
  type ToolPreset,
} from '@/shared/constants';
import type { ConversationConfig } from '@/server/modules/conversation/contracts';
import { Prompt } from '@/server/shared/prompt';
import type { Tool } from '../../domain/model/tool.base';
import { ToolSet, type ToolMember } from '../../domain/model/tool-set.vo';
import { RunConfigVO } from '../../domain/model/run-config.vo';
import type {
  AgentPromptPort,
  PrefixOptions,
} from '../../domain/port/agent-prompt.port';
import { BASE_PROMPT } from './base-prompt';
import { ToolService } from './tool.service';
import { SkillService } from './skill.service';
import {
  formatToolsToMarkdown,
  formatToolRoster,
  formatSkillRoster,
} from '@/server/modules/agent/application/service/format-tools';

export class AgentService implements OnApplicationBootstrap, AgentPromptPort {
  private readonly rulesCache = new WeakMap<Prompt, Promise<string>>();
  private readonly fixedCache = new Map<string, Promise<string>>();

  constructor(
    @Inject(ToolService) private readonly toolService: ToolService,
    @Inject(SkillService) private readonly skillService: SkillService,
  ) {}

  // 启动期预热：工具注册、技能扫描、默认预设的规则段与固定段，首条请求不必等这些。
  onApplicationBootstrap(): void {
    void this.prefix({});
  }

  /** 从 conv 侧已 parse 的 runtimeConfig 直接产出 RunConfigVO——无需二次 parse。 */
  buildResolvedRunConfig(runtimeConfig: ConversationConfig): RunConfigVO {
    return RunConfigVO.of({
      tools: this.buildToolSet(runtimeConfig).memberIds(),
      runtimeConfig,
    });
  }

  // 视图开头两条 system 消息：[规则段, 固定段]。规则段只随 base 变，固定段只随预设与剔除集变。
  async prefix(
    runtimeConfig: ConversationConfig,
    opts: PrefixOptions = {},
  ): Promise<LlmMessage[]> {
    const base = opts.base ?? BASE_PROMPT;
    const preset = resolveToolPreset(runtimeConfig.tools?.preset);
    const exclude = [...(opts.exclude ?? [])].sort();
    const [rules, fixed] = await Promise.all([
      this.rules(base),
      this.fixed(preset, exclude),
    ]);
    return [
      { role: Role.SYSTEM, content: rules },
      { role: Role.SYSTEM, content: fixed },
    ];
  }

  // 构建 ToolSet：成员 = 预设下可见的组（off 的组不进成员，executeTool 据此拒绝）；可剔除指定 id（子 agent 派生用）。
  buildToolSet(
    runtimeConfig: ConversationConfig,
    exclude: string[] = [],
  ): ToolSet {
    return this.toolSet(
      resolveToolPreset(runtimeConfig.tools?.preset),
      [...exclude].sort(),
    );
  }

  private rules(base: Prompt): Promise<string> {
    let cached = this.rulesCache.get(base);
    if (!cached) {
      cached = Promise.resolve(base.build());
      this.rulesCache.set(base, cached);
    }
    return cached;
  }

  private fixed(preset: ToolPreset, exclude: string[]): Promise<string> {
    const key = `${preset}:${exclude.join(',')}`;
    let cached = this.fixedCache.get(key);
    if (!cached) {
      cached = this.buildFixed(preset, exclude);
      this.fixedCache.set(key, cached);
    }
    return cached;
  }

  // 固定段：内联工具的完整 schema、其余工具与技能的一行目录、内联技能的正文。
  private async buildFixed(
    preset: ToolPreset,
    exclude: string[],
  ): Promise<string> {
    await Promise.all([
      this.toolService.initialize(),
      this.skillService.initialize(),
    ]);
    const toolSet = this.toolSet(preset, exclude);
    const resolve = (id: string): Tool | undefined =>
      this.toolService.resolve(id);
    const inlineTools = toolSet
      .inlineIds()
      .map(resolve)
      .filter((t): t is Tool => t !== undefined);
    const listedTools = toolSet
      .listedIds()
      .map(resolve)
      .filter((t): t is Tool => t !== undefined);
    const skillIds = new Set(toolSet.skillIds());
    const skills = (await this.skillService.getAllSkillInfo()).filter(s =>
      skillIds.has(s.id),
    );
    const listedSkills = skills.filter(
      s => groupMode(preset, s.group) === 'listed',
    );
    const inlineSkills = await Promise.all(
      skills
        .filter(s => groupMode(preset, s.group) === 'inline')
        .map(async s => ({
          skill: s,
          body: await this.skillService.getSkillContent(s.id),
        })),
    );

    let prompt = Prompt.empty();
    const toolsSection = [
      formatToolsToMarkdown(inlineTools, { detail: true }),
      listedTools.length > 0
        ? `Other available tools (one line each — full parameters via \`load tool=<id>\`):\n\n${formatToolRoster(listedTools)}`
        : '',
      ...groupNotes(preset),
    ]
      .filter(Boolean)
      .join('\n\n');
    if (toolsSection) prompt = prompt.with('Tools', toolsSection);
    const skillsSection = [
      listedSkills.length > 0
        ? `Available skills (load with \`load skill=<id>\`):\n\n${formatSkillRoster(listedSkills)}`
        : '',
      ...inlineSkills.map(
        ({ skill, body }) =>
          `Skill \`skill:${skill.id}\` — ${skill.name}\n${skill.description}\n\n${body ?? ''}`,
      ),
    ]
      .filter(Boolean)
      .join('\n\n');
    if (skillsSection) prompt = prompt.with('Skills', skillsSection);
    return prompt.build();
  }

  private toolSet(preset: ToolPreset, exclude: string[]): ToolSet {
    const excluded = new Set(exclude);
    const members: ToolMember[] = [];
    for (const id of this.toolService.getCachedToolIds()) {
      const tool = this.toolService.resolve(id);
      if (!tool || excluded.has(id)) continue;
      const mode = groupMode(preset, tool.config.group);
      if (mode === 'off') continue;
      members.push({ id, mode, kind: tool.config.kind });
    }
    const skillIds = this.skillService.getCachedSkillIds().filter(id => {
      const group = this.skillService.getSkillGroup(id);
      return (
        group !== undefined &&
        !excluded.has(id) &&
        groupMode(preset, group) !== 'off'
      );
    });
    return ToolSet.of(members, skillIds);
  }
}

// 组的补充说明，随该组的呈现方式出现：语音组列出 response_user 可用的 voice / emotion 取值。
function groupNotes(preset: ToolPreset): string[] {
  const notes: string[] = [];
  if (groupMode(preset, 'voice') !== 'off') {
    notes.push(
      `Voice reply: call \`response_user\` with \`voice: { voice, emotion }\`. Voices: ${[...TTS_VOICES].join(', ')}. Emotions: ${[...TTS_EMOTIONS].join(', ')}.`,
    );
  }
  return notes;
}
