import type { LlmMessage } from '@/shared/types/entities';
import type { ConversationConfig } from '@/server/modules/conversation/contracts';
import type { Prompt } from '@/server/shared/prompt';
import type { ToolSet } from '../model/tool-set.vo';

export interface PrefixOptions {
  /** 不进本 run 的工具与技能 id（子 agent 派生用）。 */
  exclude?: string[];
  /** 规则段的来源；缺省 BASE_PROMPT，子 agent 传 SUBAGENT_PROMPT。 */
  base?: Prompt;
}

// prompt 与工具集的构建面——作业脊柱与子 agent 经它拿到视图开头与有界工具集。
export interface AgentPromptPort {
  /** 视图开头两条 system 消息：[规则段, 固定段]；固定段由会话预设决定。 */
  prefix(
    runtimeConfig: ConversationConfig,
    opts?: PrefixOptions,
  ): Promise<LlmMessage[]>;
  buildToolSet(runtimeConfig: ConversationConfig, exclude?: string[]): ToolSet;
}
