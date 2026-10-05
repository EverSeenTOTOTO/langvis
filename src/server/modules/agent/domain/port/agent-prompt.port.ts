// conv 侧激活流程需要的 prompt 面——跨 BC 消费经 AGENT_PROMPT_PORT。
export interface AgentPromptPort {
  getSystemPrompt(): Promise<string>;
}
