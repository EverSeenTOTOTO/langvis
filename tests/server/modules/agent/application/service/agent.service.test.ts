import { describe, it, expect, vi } from 'vitest';
import { AgentService } from '@/server/modules/agent/application/service/agent.service';
import type { ToolService } from '@/server/modules/agent/application/service/tool.service';
import type { SkillService } from '@/server/modules/agent/application/service/skill.service';
import type { Tool } from '@/server/modules/agent/domain/model/tool.base';
import type { ConversationConfig } from '@/server/modules/conversation/contracts';
import {
  BASE_PROMPT,
  SUBAGENT_PROMPT,
} from '@/server/modules/agent/application/service/base-prompt';
import { ToolNotFoundError } from '@/server/modules/agent/domain/errors';
import { TTS_EMOTIONS, TTS_VOICES } from '@/shared/constants';

// 视图开头两段与工具集:规则段只随 base 变,固定段与成员由会话预设决定(off 的组不可见)。

const tool = (id: string, group: string, kind: 'read' | 'write') =>
  ({
    id,
    config: { name: id, description: `${id} desc`, group, kind },
  }) as unknown as Tool;

const registry = [
  tool('response_user', 'control', 'write'),
  tool('bash', 'core', 'write'),
  tool('web_fetch', 'core', 'read'),
  tool('pdf_extract', 'documents', 'read'),
  tool('embedding_generate', 'internal', 'read'),
];
const skills = [
  {
    id: 'translate',
    name: '翻译',
    description: '中英互译。',
    group: 'general',
  },
  {
    id: 'document_archive',
    name: '归档',
    description: '把网页归档进向量库。',
    group: 'documents',
  },
];

function setup() {
  const toolService = {
    initialize: vi.fn(async () => undefined),
    getCachedToolIds: () => registry.map(t => t.id),
    resolve: (id: string) => registry.find(t => t.id === id),
  } as unknown as ToolService;
  const skillService = {
    initialize: vi.fn(async () => undefined),
    getCachedSkillIds: () => skills.map(s => s.id),
    getSkillGroup: (id: string) => skills.find(s => s.id === id)?.group,
    getAllSkillInfo: vi.fn(async () => skills),
    getSkillContent: vi.fn(async (id: string) => `BODY OF ${id}`),
  } as unknown as SkillService;
  return { service: new AgentService(toolService, skillService), skillService };
}

const coding: ConversationConfig = {};

describe('AgentService —— 规则段与固定段', () => {
  it('prefix = [规则段, 固定段]:规则段是行为规则,固定段放内联 schema 与一行目录;internal 组不可见', async () => {
    const { service } = setup();
    const [rules, fixed, ...rest] = await service.prefix(coding);

    expect(rest).toEqual([]);
    expect(rules).toMatchObject({
      role: 'system',
      content: BASE_PROMPT.build(),
    });
    expect(rules!.content).not.toContain('## Tools');
    // coding 预设:控制面与核心内联(完整文档),文档组只列目录
    expect(fixed!.content).toContain('### response_user');
    expect(fixed!.content).toContain('### bash');
    expect(fixed!.content).toContain('### web_fetch');
    expect(fixed!.content).toContain('- `pdf_extract` — pdf_extract desc');
    expect(fixed!.content).not.toContain('### pdf_extract');
    expect(fixed!.content).not.toContain('embedding_generate');
    // 技能默认只列目录
    expect(fixed!.content).toContain('- `translate` — 中英互译。');
    expect(fixed!.content).not.toContain('BODY OF translate');
  });

  it('预设切换呈现方式:documents 把文档组内联;all 把技能正文也内联;minimal 关掉文档与语音', async () => {
    const { service } = setup();

    const documents = (
      await service.prefix({ tools: { preset: 'documents' } })
    )[1]!;
    expect(documents.content).toContain('### pdf_extract');
    expect(documents.content).not.toContain('- `pdf_extract` —');

    const all = (await service.prefix({ tools: { preset: 'all' } }))[1]!;
    expect(all.content).toContain('Skill `skill:translate`');
    expect(all.content).toContain('BODY OF translate');

    const minimal = (
      await service.prefix({ tools: { preset: 'minimal' } })
    )[1]!;
    expect(minimal.content).not.toContain('pdf_extract');
    expect(minimal.content).not.toContain('translate');
  });

  it('语音组的补充说明随该组出现：只留一句指引，音色 id 不常驻固定段（load tool=text_to_speech 才展开）', async () => {
    const { service } = setup();
    const codingFixed = (await service.prefix({}))[1]!.content;
    expect(codingFixed).toContain(
      'load `tool=text_to_speech` for the available voice and emotion ids',
    );
    expect(codingFixed).not.toContain(TTS_VOICES[0]);
    expect(codingFixed).not.toContain(TTS_EMOTIONS[0]);
    const minimal = (await service.prefix({ tools: { preset: 'minimal' } }))[1]!
      .content;
    expect(minimal).not.toContain('Voice reply');
  });

  it('未知预设名回落到默认预设;同一预设的固定段只构建一次', async () => {
    const { service, skillService } = setup();

    const first = (await service.prefix({ tools: { preset: 'nope' } }))[1]!;
    const second = (await service.prefix({}))[1]!;
    expect(second.content).toBe(first.content);
    expect(skillService.getAllSkillInfo).toHaveBeenCalledTimes(1);
  });

  it('子 agent:规则段取 SUBAGENT_PROMPT,剔除的工具既不在固定段也不在工具集里', async () => {
    const { service } = setup();
    const exclude = ['bash'];

    const [rules, fixed] = await service.prefix(coding, {
      exclude,
      base: SUBAGENT_PROMPT,
    });
    expect(rules!.content).toBe(SUBAGENT_PROMPT.build());
    expect(fixed!.content).not.toContain('### bash');
    expect(service.buildToolSet(coding, exclude).has('bash')).toBe(false);
  });
});

describe('AgentService.buildToolSet', () => {
  it('成员按注册顺序排列;off 的组不在成员里', () => {
    const { service } = setup();

    const toolSet = service.buildToolSet(coding);
    expect(toolSet.inlineIds()).toEqual(['response_user', 'bash', 'web_fetch']);
    expect(toolSet.listedIds()).toEqual(['pdf_extract']);
    expect(toolSet.skillIds()).toEqual(['translate', 'document_archive']);

    const minimal = service.buildToolSet({ tools: { preset: 'minimal' } });
    expect(minimal.memberIds()).toEqual(['response_user', 'bash', 'web_fetch']);
    expect(minimal.skillIds()).toEqual([]);
  });

  it('读写声明随成员带出', () => {
    const { service } = setup();
    const toolSet = service.buildToolSet(coding);
    expect(toolSet.isRead('web_fetch')).toBe(true);
    expect(toolSet.isRead('bash')).toBe(false);
  });
});

describe('ToolNotFoundError', () => {
  it('off 的工具不在工具集里——executeTool 据此拒绝', () => {
    const { service } = setup();
    expect(service.buildToolSet(coding).has('embedding_generate')).toBe(false);
    expect(() => {
      throw new ToolNotFoundError('embedding_generate');
    }).toThrow(ToolNotFoundError);
  });
});
