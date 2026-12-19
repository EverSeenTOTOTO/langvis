import {
  noopTelemetry,
  type RunTelemetry,
} from '@/server/shared/run-telemetry';
import type { RunStatus, UsageTotals } from '@/shared/types/observability';

/** 运行开始时执行器知道的事实；归属（用户、来源、目录类型）由记录器按会话补齐。 */
export interface RunStartInfo {
  runId: string;
  parentRunId: string | null;
  conversationId: string;
  traceId: string | null;
  workDir: string;
  modelId: string;
  preset: string;
  params: Record<string, any>;
  budget: Record<string, any>;
  /** 作业的提交时刻；子运行没有。 */
  submittedAt: Date | null;
  /** 装镜像（读对话事件）的耗时；子运行没有。 */
  loadMs?: number;
}

export interface RunOutcome {
  status: RunStatus;
  endErrorCode: string | null;
  cancelSource: 'user' | 'watchdog' | 'parent' | null;
}

/** 写侧：agent / job / conversation 三个限界上下文经它记录。每个方法都不抛进业务。 */
export interface ObservabilityPort {
  /** 运行开始：建记录行，返回该运行的遥测句柄（开关关着时是 no-op）。 */
  runStarted(info: RunStartInfo): Promise<RunTelemetry>;
  /** 终态刷写：等写链落完（上限 flushTimeoutMs），永不抛。 */
  finalize(runId: string, outcome: RunOutcome): Promise<void>;
  /** 看门狗收回租约：停在 running 的记录收成 interrupted。 */
  closeInterrupted(runId: string, errorCode: string | null): Promise<void>;
  /** 回退删作业：连带删它拉起的全部运行（含子运行）。 */
  deleteByRootJob(rootJobId: string): Promise<void>;
  /** 运行器量的落库 / 推送耗时：记到该运行当前步所在的段上。 */
  io(runId: string, kind: 'persist' | 'push', ms: number): void;
  /** 会话最近一个作业运行的用量（含子运行）：终态后的 conversation_usage 帧用。 */
  runUsageFor(conversationId: string): Promise<UsageTotals | null>;
}

export const nullObservability: ObservabilityPort = {
  runStarted: async () => noopTelemetry,
  finalize: async () => undefined,
  closeInterrupted: async () => undefined,
  deleteByRootJob: async () => undefined,
  io: () => undefined,
  runUsageFor: async () => null,
};
