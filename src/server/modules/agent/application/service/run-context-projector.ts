import { Inject } from '@nestjs/common';
import type { LlmMessage } from '@/shared/types/entities';
import type {
  ConversationEvent,
  ToolResultPayload,
} from '@/shared/types/conversation-event';
import type { RunEvent } from '@/shared/types/events';
import { PINNED_TOOLS } from '@/shared/constants';
import {
  SNAPSHOT_PROMPT,
  coveredBefore,
  projectContext,
  renderRow,
} from '@/server/shared/context';
import type { ContextConfig } from '@/server/shared/context';
import {
  buildSummaryContent,
  compact,
  verbatimAsks,
} from '@/server/shared/compaction';
import { estimateTokens } from '@/server/utils/estimateTokens';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry/model-registry.port';
import { MODEL_REGISTRY_PORT } from '@/server/infrastructure/model-registry/model-registry.port';
import { LLM_PORT, type LlmPort } from '@/server/shared/llm.port';
import { CACHE_PORT } from '@/server/modules/agent/agent.di-tokens';
import type { CachePort } from '@/server/modules/agent/domain/port/cache.port';
import type {
  AgentRunContext,
  RunProjector,
  RunView,
} from '@/server/modules/agent/domain/port/agent-run-context.port';
import { appendRow } from '@/server/modules/agent/domain/model/run-log';
import Logger from '@/server/utils/logger';

/** 不可恢复超窗时向用户解释的消息（与守卫文案风格一致）。 */
export const overflowMessage = (reason: string) =>
  `This reply couldn't be produced: ${reason}. Start a new session, lower the conversation compaction threshold, or use a larger-context model.`;

/** 保留窗口：压缩后尽量逐字留下的近期范围（占窗口的比例），切点落在轮次边界。 */
const KEEP_RATIO = 0.25;
/** 单次压缩调用的输入预算：压缩模型窗口的这一比例——留 prompt 与快照输出的开销。 */
const COMPACT_BUDGET_RATIO = 0.75;
/** 压缩失败后的冷却：日志再长这么多行才重试，免得每个 tick 都去撞同一面墙。 */
const COMPACT_RETRY_ROWS = 8;
const DEFAULT_THRESHOLD = 0.8;

const isPinned = (e: ConversationEvent): boolean =>
  e.type === 'tool_result' &&
  PINNED_TOOLS.has((e.payload as ToolResultPayload).tool ?? '');

// 视图接缝的实现（per-run 瞬态）：每个 tick 调模型之前把日志镜像投影成 LLM 视图；
// 视图超过 contextSize×threshold 就先压缩——往镜像追加一条 summary 行（规则见 docs/context-compaction.md）。
export class RunContextProjector implements RunProjector {
  private readonly logger = Logger.child({ source: 'RunContextProjector' });
  /** 上次投影的 tokens/日志长度——超阈值的增量估算用；首次投影前 tokens 为 null（从前缀起算）。 */
  private lastTokens: number | null = null;
  private lastLen = 0;
  /** 本 tick 已折叠：待视图算出后补 afterTokens 再发遥测。 */
  private pendingCompaction: {
    beforeTokens: number;
    scope: 'conversation' | 'turn';
  } | null = null;
  /** 用量遥测节律：首个 tick 不报（单次调用即终态的 run 没有 loop_usage），其后每 tick 一次。 */
  private ticked = false;
  /** 上次压缩失败时的日志长度（冷却位）；null = 不在冷却。 */
  private failedAtLen: number | null = null;

  constructor(
    @Inject(MODEL_REGISTRY_PORT)
    private readonly modelRegistry: ModelRegistryPort,
    @Inject(LLM_PORT) private readonly llm: LlmPort,
    @Inject(CACHE_PORT) private readonly cache: CachePort,
  ) {}

  async project(ctx: AgentRunContext): Promise<RunView> {
    const total = this.modelRegistry.resolveContextSize(
      ctx.config.runtimeConfig,
    );
    const events: RunEvent[] = [];
    // 压缩检查点 = 每次调模型之前：超阈值先折叠，视图反映折叠后的样子。
    await this.compactIfOver(ctx, total, events);

    const messages = projectContext(ctx.log, {
      prefix: ctx.prefix,
      trailer: ctx.trailer,
    });
    const tokens = estimateTokens(messages);
    this.lastTokens = tokens;
    this.lastLen = ctx.log.length;

    // 遥测由知情人塑形、loop 直发：压缩 → 用量；折叠后仍装不下 → 超窗文案。
    if (this.pendingCompaction) {
      events.unshift({
        type: 'context_compacted',
        scope: this.pendingCompaction.scope,
        beforeTokens: this.pendingCompaction.beforeTokens,
        afterTokens: tokens,
      });
      this.pendingCompaction = null;
    }
    let overflow: RunView['overflow'];
    if (total && tokens > total) {
      const inFlightRows = ctx.log.length - inFlightStart(ctx.log);
      const reason =
        inFlightRows === 0
          ? "the conversation history already fills the model's context window"
          : "the conversation already fills the model's context window";
      const text = overflowMessage(reason);
      this.logger.error(
        `unrecoverable overflow (run ${ctx.runId}): ${tokens} > ${total} (${reason})`,
      );
      events.push({ type: 'text_chunk', content: text });
      overflow = { seedFills: inFlightRows === 0, text };
    }
    if (this.ticked) events.push({ type: 'loop_usage', used: tokens, total });
    this.ticked = true;

    return { messages, tokens, total, overflow, events };
  }

  /** 超阈值判定用增量估算（上次投影 + 其后追加的行）；压缩本身可能调 LLM，只在必要时发生。 */
  private async compactIfOver(
    ctx: AgentRunContext,
    total: number | undefined,
    events: RunEvent[],
  ): Promise<void> {
    const cfg = ctx.config.runtimeConfig.context;
    if (!total || !cfg || ctx.signal.aborted) return;
    if (
      this.failedAtLen !== null &&
      ctx.log.length < this.failedAtLen + COMPACT_RETRY_ROWS
    ) {
      return;
    }
    const appended = ctx.log
      .slice(this.lastLen)
      .map(renderRow)
      .filter((m): m is LlmMessage => m !== null);
    // 阈值量的是完整视图：前缀与视图末尾的环境块同样占窗口，首次投影没有上次读数，从它们起算
    const base =
      this.lastTokens ??
      estimateTokens([...ctx.prefix, ...(ctx.trailer ?? [])]);
    const est = base + estimateTokens(appended);
    if (est > total * (cfg.threshold ?? DEFAULT_THRESHOLD)) {
      await this.compactNow(ctx, total, cfg, est, events);
    }
  }

  /** 压缩一次：选切点 → 归档 → 快照 → 追加 summary 行。任何一步失败都不落行，视图不变。 */
  private async compactNow(
    ctx: AgentRunContext,
    total: number,
    cfg: ContextConfig,
    beforeTokens: number,
    events: RunEvent[],
  ): Promise<void> {
    const chosen = this.chooseCut(ctx, total);
    if (!chosen) return;
    const { cut, scope } = chosen;

    // 被覆盖的视图部分 = cut 之前的行按模型所见渲染（pinned 结果原样保留，不参与折叠）
    const covered = projectContext(
      ctx.log.filter(e => e.seq < cut && !isPinned(e)),
      { prefix: [] },
    );
    const archivePath = await this.archive(ctx, covered);

    const modelId = cfg.modelId ?? ctx.config.runtimeConfig.model?.modelId;
    const budgetTokens = Math.floor(
      (this.modelRegistry.resolveContextSize({ model: { modelId } }) ?? total) *
        COMPACT_BUDGET_RATIO,
    );
    let snapshot: string;
    try {
      snapshot = await compact({
        messages: covered,
        budgetTokens,
        signal: ctx.signal,
        prompt: SNAPSHOT_PROMPT,
        modelId,
        llm: this.llm,
      });
    } catch (err) {
      if (ctx.signal.aborted) {
        this.logger.debug(`compact aborted (run ${ctx.runId})`);
        return;
      }
      this.logger.warn(
        `compact failed (run ${ctx.runId}): ${(err as Error)?.message ?? err}`,
      );
      this.failedAtLen = ctx.log.length;
      return;
    }
    if (!snapshot) {
      this.logger.warn(
        `compact returned empty (run ${ctx.runId}), view unchanged`,
      );
      this.failedAtLen = ctx.log.length;
      return;
    }

    const content = buildSummaryContent({
      asks: verbatimAsks(ctx.log, cut),
      snapshot,
      archivePath,
    });
    events.push(
      appendRow(
        ctx.log,
        {
          type: 'compact',
          payload: {
            content,
            cut,
            ...(archivePath && { archivePath }),
          },
        },
        ctx.runId,
      ),
    );
    this.pendingCompaction = { beforeTokens, scope };
    this.logger.info(
      `compacted (run ${ctx.runId}, ${scope}): cut at seq ${cut}, view was ≈${beforeTokens} tokens`,
    );
  }

  // 选切点:保留窗口(contextSize×KEEP_RATIO)内尽量多留完整轮次;
  // 在途轮次自己就超窗时切在它内部——从末尾往回留到窗口为止。没有可折内容 → null。
  private chooseCut(
    ctx: AgentRunContext,
    total: number,
  ): { cut: number; scope: 'conversation' | 'turn' } | null {
    const log = ctx.log;
    const lastAnchor = log.findLastIndex(e => e.type === 'user_input');
    // 在途轮次起点(没有提问行 → 整个日志视作一轮,如子 agent;在途轮次尚无产出时 head == length)
    const head = lastAnchor + 1;

    const keepTokens = total * KEEP_RATIO;
    const sizes = log.map(e => {
      const m = renderRow(e);
      return m ? estimateTokens([m]) : 0;
    });
    const sizeOf = (from: number, to: number): number => {
      let n = 0;
      for (let i = from; i < to; i++) n += sizes[i]!;
      return n;
    };

    if (sizeOf(head, log.length) > keepTokens) {
      let acc = 0;
      let i = log.length;
      while (i - 1 >= head && acc + sizes[i - 1]! <= keepTokens) {
        i--;
        acc += sizes[i]!;
      }
      return { cut: log[Math.min(i, log.length - 1)]!.seq, scope: 'turn' };
    }

    const anchors: number[] = [];
    for (let i = 0; i <= lastAnchor; i++) {
      if (log[i]!.type === 'user_input') anchors.push(i);
    }
    let keep = anchors.length - 1; // 至少保留在途轮次
    let acc = sizeOf(head, log.length);
    while (
      keep - 1 >= 0 &&
      acc + sizeOf(anchors[keep - 1]!, anchors[keep]!) <= keepTokens
    ) {
      keep--;
      acc += sizeOf(anchors[keep]!, anchors[keep + 1]!);
    }
    if (keep <= 0) return null;
    const cut = log[anchors[keep]!]!.seq;
    return cut > coveredBefore(log) ? { cut, scope: 'conversation' } : null;
  }

  /** 归档：被覆盖部分的原文写成文件（与写入时限流同一落盘通道），路径写进 summary 供 rg 回查。 */
  private async archive(
    ctx: AgentRunContext,
    covered: LlmMessage[],
  ): Promise<string | undefined> {
    if (covered.length === 0) return undefined;
    const text = covered.map(m => `[${m.role}]: ${m.content}`).join('\n\n');
    try {
      const ref = await this.cache.offload(ctx.workDir, text, 'compact');
      return ref.$cached;
    } catch (err) {
      this.logger.warn(
        `compact archive failed (run ${ctx.runId}): ${(err as Error)?.message ?? err}`,
      );
      return undefined;
    }
  }
}

/** 在途轮次起点（最后一个提问行之后）；没有提问行 → 0。 */
function inFlightStart(log: ConversationEvent[]): number {
  return log.findLastIndex(e => e.type === 'user_input') + 1;
}
