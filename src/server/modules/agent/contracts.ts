// agent 模块公共面:类型经此桥出(跨 BC 只允许 import contracts / di-tokens)。
export type {
  AgentEnginePort,
  InputSubmitResult,
} from './domain/port/agent-engine.port';
export type { AgentPromptPort } from './domain/port/agent-prompt.port';
export type { LaunchParams } from './domain/port/agent-run-context.port';
export { classifyError } from './domain/errors/error-code';
