import type { EnrichedEvent } from '@/shared/types/events';
import type { GuardDecision, GuardGate } from '@/shared/types/observability';

/** 计时标记：一步里的段边界——投影、模型调用前后、原话落库后、解析后、守卫后、工具后。 */
export type TelemetryMark =
  | 'stepStart'
  | 'projected'
  | 'chatStart'
  | 'chatDone'
  | 'committed'
  | 'parsed'
  | 'parseFailed'
  | 'reviewed'
  | 'toolsDone';

/** 一步的事实：视图大小、空响应、解析失败原文、守卫决定——循环在知情的时刻报给记录器。 */
export interface StepMeta {
  viewTokens?: number;
  viewWindowTokens?: number | undefined;
  emptyResponse?: boolean;
  parseFailed?: boolean;
  parseError?: string | null;
  rawText?: string | null;
  guardDecision?: GuardDecision;
  guardGate?: GuardGate | null;
}

/** 运行遥测（每运行一个）：循环的计时标记是第三个接缝；执行器报事件，运行器报落库与推送耗时。 */
export interface RunTelemetry {
  mark(point: TelemetryMark): void;
  meta(info: StepMeta): void;
  observe(event: EnrichedEvent): void;
  /** 运行器量的落库 / 推送耗时：从所在段的墙钟里扣回，各归各的环节。 */
  io(kind: 'persist' | 'push', ms: number): void;
  slowQuery(ms: number, sql: string): void;
}

/** 没有记录器（开关关着、测试）时的空实现：循环不必关心有没有人听。 */
export const noopTelemetry: RunTelemetry = {
  mark: () => undefined,
  meta: () => undefined,
  observe: () => undefined,
  io: () => undefined,
  slowQuery: () => undefined,
};
