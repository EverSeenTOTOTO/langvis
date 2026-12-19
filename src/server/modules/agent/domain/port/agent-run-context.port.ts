import type { RunConfigVO } from '../model/run-config.vo';
import type { AgentRun } from '../model/agent-run.entity';
import type { RunEvent } from '@/shared/types/events';
import type { LlmPort } from '@/server/shared/llm.port';
import type { CachePort } from './cache.port';
import type { AuthorizationPort } from './authorization.port';
import type { LoopGuards, UsagePool } from '../model/hook';
import type { ToolOutputPipeline } from '../model/tool-output-pipeline';
import type { ToolSet } from '../model/tool-set.vo';
import type { LlmMessage } from '@/shared/types/entities';
import type { ContextBudget } from '@/server/shared/context/budget';
import type {
  ConversationEvent,
  ToolDigest,
} from '@/shared/types/conversation-event';
import type { ConversationConfig } from '@/server/modules/conversation/contracts';
import type {
  RunTelemetry,
  StepMeta,
  TelemetryMark,
} from '@/server/shared/run-telemetry';

export type { RunTelemetry, StepMeta, TelemetryMark };

/** 工具执行结果：observation 供模型回灌；status 作终态判定（如 response_user 失败不退出）。 */
export interface ToolRunResult {
  observation: string;
  status: 'pending' | 'completed' | 'failed';
  /** 原始输出：主循环据它识别加载的资源句柄。 */
  output?: unknown;
  /** 结构化摘要，随 tool_result 行落库。 */
  digest?: ToolDigest;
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
  /** 不可恢复超窗（折叠后仍装不下）；text = 收尾解释文案，loop 落一条 assistant 后停。 */
  overflow?: { seedFills: boolean; text: string };
  /** 压缩与用量遥测（context_compacted / snapshot / loop_usage）——由知情人（投影器）塑形。 */
  events: RunEvent[];
}

/** 视图接缝：主循环每个 tick 调模型之前调用一次——投影日志成 LLM 视图，超阈值时先压缩。 */
export interface RunProjector {
  project(ctx: AgentRunContext): Promise<RunView>;
}

/** 对话无关的 run 启动参数——作业运行器与子 agent 都用它驱动引擎。 */
export interface LaunchParams {
  runId: string;
  workDir: string;
  /** 会话句柄：授权 grant 按 conversationId 持久（workDir 文件），跨 run 复用。 */
  conversationId: string;
  /** 会话侧一次性 parse 的运行时配置（agent 直接复用，不再二次 parse）。 */
  runtimeConfig: ConversationConfig;
  /** 视图前缀:永不折叠的常驻部分(主 run = system;子 agent = system + 任务)。 */
  prefix: LlmMessage[];
  /** 会话环境块(日期/git 概要/根目录),运行器每次启动现算:进视图末尾,不落库。 */
  environment?: string;
  /** 启动时的日志(历史事件);运行中引擎往镜像追加本轮的行。 */
  events: ConversationEvent[];
  /** 该 run 的有界工具集——executeTool 仅允许集合内成员。会话 run 传全集,子 agent 传子集。 */
  toolSet: ToolSet;
  /** 父 run 的取消信号（子 agent 用）；父 abort 时传播并 cancel 本 run。 */
  parentSignal?: AbortSignal;
  /** 用量池(子 agent 用):不传则本 run 新建一个——子 agent 传父的,消耗才计入父的预算。 */
  usagePool?: UsagePool;
  /** 父运行 id（子 agent 用）：运行记录挂在父下；不传即作业运行，runId 就是作业 id。 */
  parentRunId?: string;
  /** 作业的提交时刻（作业 createdAt）：排队等待 = 开始运行 − 提交；子运行没有。 */
  submittedAt?: Date;
  /** 装镜像（读对话事件）的耗时，运行器量的；子运行没有。 */
  loadMs?: number;
}

export interface AgentRunContext {
  readonly run: AgentRun;
  readonly config: RunConfigVO;
  readonly runId: string;
  readonly workDir: string;
  /** 会话句柄。授权 grant 键控见 workDir 与 AuthorizationPort。 */
  readonly conversationId: string;
  readonly signal: AbortSignal;
  /** 作业级用量池:守卫的用量闸按它判;子 agent 与父共用同一个对象。 */
  readonly usagePool: UsagePool;
  readonly llm: LlmPort;
  readonly cache: CachePort;
  /** 横切授权能力（Action×Resource，workDir 持久 + HITL）。 */
  readonly auth: AuthorizationPort;
  /** 视图前缀:永不折叠。 */
  readonly prefix: LlmMessage[];
  /** 日志镜像:启动时读出的历史 + 本轮追加的行;与落库行一一对应(顺序、seq)。引擎只往末尾追加。 */
  log: ConversationEvent[];
  /** 垫在视图末尾的不落库内容(会话环境、后台任务未读输出):前缀保持稳定,服务商前缀缓存才命中。 */
  trailer?: LlmMessage[];
  /** 守卫集(per-run 瞬态):动作解析之后、执行之前逐个 review;缺省即没有守卫。 */
  readonly hooks?: LoopGuards;
  readonly projector: RunProjector;
  /** 工具产出管线（per-run）：observation 定稿、摘要、收口。 */
  readonly pipeline: ToolOutputPipeline;
  /** 运行遥测（per-run）：计时标记与事件 observation 的去向；缺省 no-op。 */
  readonly telemetry: RunTelemetry;
  /** 上下文预算（per-run）：由模型窗口推导，见 contextBudget；压缩与写入限流都从它取数。 */
  readonly budget?: ContextBudget;
  /** 本 tick 实际发给模型的视图(投影后由 loop 赋值;守卫据此估算发送量)。 */
  projected: LlmMessage[];
  /** 该 run 的有界工具集（含并发声明——loop 批调度据此分级 parallel/serial）。 */
  readonly toolSet?: ToolSet;
  // 本 tick 权威解析出的动作：loop 解析后赋值，hook 据此拦截而不各自 re-parse。
  pendingActions?: readonly ParsedAction[];
}
