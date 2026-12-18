import { Inject } from '@nestjs/common';
import type { LlmMessage } from '@/shared/types/entities';
import type {
  ConversationEvent,
  ResourcePayload,
} from '@/shared/types/conversation-event';
import type { RunEvent } from '@/shared/types/events';
import {
  SNAPSHOT_PROMPT,
  coveredBefore,
  projectContext,
  renderRow,
  resourcePlacement,
} from '@/server/shared/context';
import type {
  ContextConfig,
  ResourcePlacement,
  ResourceView,
} from '@/server/shared/context';
import {
  buildLedger,
  buildSummaryContent,
  compact,
  verbatimAsks,
} from '@/server/shared/compaction';
import { estimateTokens } from '@/server/utils/estimateTokens';
import { MODEL_REGISTRY_PORT } from '@/server/infrastructure/model-registry/model-registry.port';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry/model-registry.port';
import { LLM_PORT, type LlmPort } from '@/server/shared/llm.port';
import { CACHE_PORT } from '@/server/modules/agent/agent.di-tokens';
import type { CachePort } from '@/server/modules/agent/domain/port/cache.port';
import type {
  AgentRunContext,
  RunProjector,
  RunView,
} from '@/server/modules/agent/domain/port/agent-run-context.port';
import { appendRow } from '@/server/modules/agent/domain/model/run-log';
import { ToolService } from './tool.service';
import { SkillService } from './skill.service';
import { formatToolsToMarkdown } from './format-tools';
import type { SkillInfo } from '@/shared/types';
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

/** 保留区预算：窗口的一成，夹在 2k–12k 之间；没有窗口信息时按 4k。 */
const keptBudget = (total: number | undefined): number =>
  total ? Math.max(2000, Math.min(Math.floor(total * 0.1), 12000)) : 4000;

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
  /** 句柄 → 正文；每个 run 只解析一次（技能文件的改动在下一个作业生效）。 */
  private readonly resolved = new Map<string, string | null>();

  constructor(
    @Inject(MODEL_REGISTRY_PORT)
    private readonly modelRegistry: ModelRegistryPort,
    @Inject(LLM_PORT) private readonly llm: LlmPort,
    @Inject(CACHE_PORT) private readonly cache: CachePort,
    @Inject(ToolService) private readonly toolService: ToolService,
    @Inject(SkillService) private readonly skillService: SkillService,
  ) {}

  async project(ctx: AgentRunContext): Promise<RunView> {
    const total = this.modelRegistry.resolveContextSize(
      ctx.config.runtimeConfig,
    );
    const events: RunEvent[] = [];
    await this.warmResources(ctx.log);
    // 压缩检查点 = 每次调模型之前：超阈值先折叠，视图反映折叠后的样子。
    await this.compactIfOver(ctx, total, events);

    const messages = projectContext(ctx.log, {
      prefix: ctx.prefix,
      trailer: ctx.trailer,
      resources: this.resources(total),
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
      .map(e => renderRow(e, this.resolve))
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
    // 没有可折的内容：同样进入冷却，免得每 tick 白算一遍
    if (!chosen) {
      this.failedAtLen = ctx.log.length;
      return;
    }
    const { cut, scope } = chosen;
    const resources = this.resources(total);

    // 被覆盖的视图部分 = cut 之前的行按模型所见渲染；已加载的资源不进归档（可重新加载）
    const covered = projectContext(
      ctx.log.filter(e => e.seq < cut && e.type !== 'resource'),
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

    // 痕迹由代码写：被覆盖区间里的加载记录与工具执行，不交给自然语言快照
    const placement = resourcePlacement(
      ctx.log,
      { prefix: [], resources },
      cut,
    );
    const content = buildSummaryContent({
      asks: verbatimAsks(ctx.log, cut),
      resources: await this.resourceTrace(ctx.log, cut, placement),
      ledger: buildLedger(ctx.log, cut),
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
      const m = renderRow(e, this.resolve);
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

  // ── 已加载资源 ──────────────────────────────────────────────────────────

  private resources(total: number | undefined): ResourceView {
    return { resolve: this.resolve, budgetTokens: keptBudget(total) };
  }

  private resolve = (handle: string): string | undefined => {
    const content = this.resolved.get(handle);
    return content ?? undefined;
  };

  /** 投影前补齐镜像里还没解析过的句柄。 */
  private async warmResources(
    log: readonly ConversationEvent[],
  ): Promise<void> {
    const pending = new Set<string>();
    for (const e of log) {
      const handle = (e.payload as ResourcePayload).handle;
      if (e.type === 'resource' && !this.resolved.has(handle)) {
        pending.add(handle);
      }
    }
    for (const handle of pending) {
      this.resolved.set(handle, await this.fetchResource(handle));
    }
  }

  private async fetchResource(handle: string): Promise<string | null> {
    const sep = handle.indexOf(':');
    const id = handle.slice(sep + 1);
    if (handle.startsWith('skill:')) {
      return (await this.skillService.getSkillContent(id)) ?? null;
    }
    if (handle.startsWith('tool:')) {
      const tool = this.toolService.resolve(id);
      return tool ? formatToolsToMarkdown([tool], { detail: true }) : null;
    }
    return null;
  }

  /** 痕迹里的已加载资源清单：被覆盖的加载记录逐个说明去向（全文仍在保留区，或需要重新加载）。 */
  private async resourceTrace(
    log: readonly ConversationEvent[],
    cut: number,
    placement: ResourcePlacement,
  ): Promise<string> {
    const skills = await this.skillService.getAllSkillInfo();
    const lines: string[] = [];
    for (const e of log) {
      if (e.seq >= cut) break;
      if (e.type !== 'resource') continue;
      const { handle } = e.payload as ResourcePayload;
      const where = placement.kept.includes(handle)
        ? 'full text is kept below'
        : `evicted — reload with \`load ${handle.replace(':', '=')}\``;
      lines.push(`- ${handle} — ${this.describe(handle, skills)} (${where})`);
    }
    return lines.join('\n');
  }

  private describe(handle: string, skills: SkillInfo[]): string {
    const [kind, id] = handle.split(':', 2) as [string, string];
    if (kind === 'skill') {
      return skills.find(s => s.id === id)?.description ?? '';
    }
    return (this.toolService.resolve(id)?.config.description ?? '')
      .split('\n')[0]!
      .slice(0, 120);
  }
}

/** 在途轮次起点（最后一个提问行之后）；没有提问行 → 0。 */
function inFlightStart(log: ConversationEvent[]): number {
  return log.findLastIndex(e => e.type === 'user_input') + 1;
}
