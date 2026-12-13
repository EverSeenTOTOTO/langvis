import type { ToolSet } from '../model/tool-set.vo';

// prompt 与工具集的构建面——作业脊柱经 AGENT_PROMPT_PORT 消费(种子装配用)。
export interface AgentPromptPort {
  getSystemPrompt(): Promise<string>;
  buildToolSet(): ToolSet;
}
