import type { RunConfigVO } from '../model/run-config.vo';
import type { AgentRun } from '../model/agent-run.entity';
import type { RunEvent } from '@/shared/types/events';
import type { LlmPort } from '@/server/shared/llm.port';
import type { CachePort } from './cache.port';
import type { AuthorizationPort } from './authorization.port';
import type { HookPlan } from '../model/hook';
import type { ToolSet } from '../model/tool-set.vo';
import type { LlmMessage } from '@/shared/types/entities';
import type { ConversationConfig } from '@/server/modules/conversation/contracts';

/** 工具执行结果：observation 供模型回灌；status 作终态判定（如 response_user 失败不退出）。 */
export interface ToolRunResult {
  observation: string;
  status: 'pending' | 'completed' | 'failed';
}

/** 工具执行能力；executor 持有，显式注入 loop。 */
export type ToolExecutor = (
  toolName: string,
  args: Record<string, unknown>,
) => AsyncGenerator<RunEvent, ToolRunResult, void>;

/** 解析出的 ReAct 动作。loop 权威解析一次后挂到 ctx.pendingActions，pre-action hook 直接读、不再各自 parse。 */
export interface ParsedAction {
  tool: string;
  input: Record<string, unknown>;
}

/** 读时投影结果：LLM 所见视图 + 用量 + 溢出信号 + 投影器遥测事件（loop 直发）。 */
export interface RunView {
  messages: LlmMessage[];
  tokens: number;
  total: number | undefined;
  /** 不可恢复超窗（trim/fold 后仍装不下）；text = 收尾解释文案，loop 落一条 assistant 后停。 */
  overflow?: { seedFills: boolean; text: string };
  /** trim/micro-compact 增量遥测 + 超窗 hook/text_chunk——由知情人（投影器）塑形。 */
  events: RunEvent[];
}

/** run 上下文投影器：append-only 日志 → LLM 视图（trim/micro-compact 读时过滤 + fold 追加标记）。 */
export interface RunProjector {
  project(ctx: AgentRunContext): Promise<RunView>;
  afterObservation(ctx: AgentRunContext): AsyncGenerator<RunEvent, void, void>;
}

/** 对话无关的 run 启动参数——作业运行器与子 agent 都用它驱动引擎。 */
export interface LaunchParams {
  runId: string;
  workDir: string;
  /** 会话句柄：授权 grant 按 conversationId 持久（workDir 文件），跨 run 复用。 */
  conversationId: string;
  /** 会话侧一次性 parse 的运行时配置（agent 直接复用，不再二次 parse）。 */
  runtimeConfig: ConversationConfig;
  /** run 初始消息——assembleSeed 产物(system+today+会话投影,assistant 已是信封原文 raw)。 */
  seed: LlmMessage[];
  /** 种子前缀边界:[0,seedBase) 逐字不折叠;由 assembleSeed 决定。 */
  seedBase: number;
  /** 该 run 的有界工具集——executeTool 仅允许集合内成员。会话 run 传全集,子 agent 传子集。 */
  toolSet: ToolSet;
  /** 是否允许 HITL。会话 run = true；子 agent = false。 */
  interactive: boolean;
  /** 父 run 的取消信号（子 agent 用）；父 abort 时传播并 cancel 本 run。 */
  parentSignal?: AbortSignal;
}

export interface AgentRunContext {
  readonly run: AgentRun;
  readonly config: RunConfigVO;
  readonly runId: string;
  readonly workDir: string;
  /** 会话句柄。授权 grant 键控见 workDir 与 AuthorizationPort。 */
  readonly conversationId: string;
  readonly signal: AbortSignal;
  readonly llm: LlmPort;
  readonly cache: CachePort;
  /** 横切授权能力（Action×Resource，workDir 持久 + HITL）。 */
  readonly auth: AuthorizationPort;
  messages: LlmMessage[];
  readonly base: number;
  readonly hooks?: HookPlan;
  readonly projector: RunProjector;
  /** 本 tick 的 LLM 视图（pre-llm 投影后由 loop 赋值；hook 据此估算真实发送量）。 */
  projected?: LlmMessage[];
  /** 该 run 的有界工具集（含并发声明——loop 批调度据此分级 parallel/serial）。 */
  readonly toolSet?: ToolSet;
  // 本 tick 权威解析出的动作：loop 解析后赋值，hook 据此拦截而不各自 re-parse。
  pendingActions?: readonly ParsedAction[];
  /** 是否允许 HITL。conv run = true；子 agent = false。ToolCall 经 ToolCallContext 透传给工具。 */
  readonly interactive: boolean;
}
