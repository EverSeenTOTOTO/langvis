import { Inject } from '@nestjs/common';
import { Role } from '@/shared/entities/Message';
import type { LlmMessage } from '@/shared/types/entities';
import type { RunEvent } from '@/shared/types/events';
import { SNAPSHOT_PROMPT } from '@/server/shared/context';
import { fold } from '@/server/shared/compaction';
import { estimateTokens } from '@/server/utils/estimateTokens';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry.port';
import { MODEL_REGISTRY_PORT } from '@/server/infrastructure/model-registry.port';
import type { LlmPort } from '@/server/shared/llm.port';
import { LLM_PORT } from '@/server/infrastructure/llm/llm.tokens';
import { CACHE_PORT } from '@/server/modules/agent/agent.di-tokens';
import type { CachePort } from '@/server/modules/agent/domain/port/cache.port';
import type {
  AgentRunContext,
  ParsedAction,
  RunProjector,
  RunView,
} from '@/server/modules/agent/domain/port/agent-run-context.port';
import { classifyRecallParsed } from '@/server/modules/agent/domain/offload/offload-recall';
import { isPinnedObservation } from '@/server/modules/agent/domain/offload/pin';
import {
  OFFLOADED_MARK,
  OBSERVATION_PREFIX,
  CHUNK_SIZE,
  candidateBody,
  fcIdFromStub,
  hintForObservation,
  hintForUser,
  hintFromAction,
  parseAssistantAt,
  stubContent,
} from '@/server/modules/agent/domain/offload/offload-stub';
import { ToolIds } from '@/shared/constants';
import Logger from '@/server/utils/logger';

/** 不可恢复超窗时向用户解释的消息（与 stop hook 文案风格一致）。 */
export const overflowMessage = (reason: string) =>
  `This reply couldn't be produced: ${reason}. Start a new session, lower the conversation compaction threshold, or use a larger-context model.`;

const DEFAULT_TRIM_AGE = 2;
const DEFAULT_KEEP_RECENT = 4;
const DEFAULT_COMPACT_STEP_THRESHOLD = 20;
const DEFAULT_COMPACT_AGE = 8;

interface StubMemo {
  content: string;
  fcId: string | null;
}

// run 上下文读时投影器：ctx.messages 在 run 内 append-only，LLM 所见 = 每 tick 投影视图。trim（age 桩化，offload
// 按日志行 memo）与 micro-compact（步数门控丢弃）为视图过滤；fold = 追加标记行（不 splice）。规则自 stages 时代移植。
export class RunContextProjector implements RunProjector {
  private readonly logger = Logger.child({ source: 'RunContextProjector' });
  /** 桩 memo：日志行 → 桩内容 + fc 句柄（盘文件一次写定，跨 tick 稳定）。 */
  private readonly stubs = new Map<LlmMessage, StubMemo>();
  /** fold 标记：追加行 + 日志下标 + 该折的可见起点（保留段与后续轮次从此可见）。 */
  private readonly markers: Array<{
    msg: LlmMessage;
    index: number;
    visibleFrom: number;
  }> = [];
  /** 各次折叠豁免的 pinned 对日志下标（跨折累积，视图重排到标记之后）。 */
  private readonly pinnedCarry: number[] = [];
  /** 上次投影的 tokens/日志长度——afterObservation 增量估算用。 */
  private lastTokens = 0;
  private lastLen = 0;
  /** 遥测去重：桩/丢总数变化才发事件。 */
  private prevStubbed = 0;
  private prevDropped = 0;

  constructor(
    @Inject(MODEL_REGISTRY_PORT)
    private readonly modelRegistry: ModelRegistryPort,
    @Inject(LLM_PORT) private readonly llm: LlmPort,
    @Inject(CACHE_PORT) private readonly cache: CachePort,
  ) {}

  async project(ctx: AgentRunContext): Promise<RunView> {
    const list = ctx.messages;
    const base = ctx.base;
    const context = ctx.config.runtimeConfig.context;
    const total = this.modelRegistry.resolveContextSize(
      ctx.config.runtimeConfig,
    );

    // 视图装配：seed 逐字 + [最新标记] + 跨折 pinned 对（日志序）+ 上折可见起点后的全部行（跳过历史标记行）。
    // srcIdx 与 visible 并行——视图行 → 日志行反查（memo 键）。
    const latest = this.markers.at(-1);
    const markerSet = new Set(this.markers.map(m => m.index));
    const visible: LlmMessage[] = [];
    const srcIdx: Array<number | undefined> = [];
    for (let i = 0; i < base; i++) {
      visible.push(list[i]!);
      srcIdx.push(i);
    }
    let markerViewIdx = -1;
    if (latest) {
      markerViewIdx = visible.length;
      visible.push(latest.msg);
      srcIdx.push(undefined);
      for (const i of this.pinnedCarry) {
        visible.push(list[i]!);
        srcIdx.push(i);
      }
      for (let i = latest.visibleFrom; i < list.length; i++) {
        if (markerSet.has(i)) continue;
        visible.push(list[i]!);
        srcIdx.push(i);
      }
    } else {
      for (let i = base; i < list.length; i++) {
        visible.push(list[i]!);
        srcIdx.push(i);
      }
    }
    const len = visible.length;

    // age(vi) = vi 之后 assistant 数（与 stages 时代同口径，视图上计算）。
    const age = new Array<number>(len);
    let suffix = 0;
    for (let i = len - 1; i >= 0; i--) {
      age[i] = suffix;
      if (visible[i]!.role === 'assistant') suffix++;
    }

    const parsedByIndex = new Map<number, ParsedAction | null>();
    const parsedAt = (i: number): ParsedAction | null => {
      if (i < 0) return null;
      if (!parsedByIndex.has(i))
        parsedByIndex.set(i, parseAssistantAt(visible, i));
      return parsedByIndex.get(i)!;
    };

    // 源行定位：并行数组直查（undefined = 标记行等投影器自造行，无日志源）。
    const sourceOf = (vi: number): LlmMessage | undefined => {
      const idx = srcIdx[vi];
      return idx === undefined ? undefined : list[idx]!;
    };

    // trim 规则（stages 时代公式）：窗外 + 够老 + candidate + 够长 + observation 配对门 → 桩替换（memo 一次）。
    const trim = context?.trim;
    const trimAge = trim?.age ?? DEFAULT_TRIM_AGE;
    const keepRecent = trim?.keepRecent ?? DEFAULT_KEEP_RECENT;
    const contents: string[] = [];
    for (let vi = base; vi < len; vi++) {
      const row = visible[vi]!;
      const src = sourceOf(vi);
      const memoed = src ? this.stubs.get(src) : undefined;
      if (memoed) {
        contents.push(memoed.content);
        continue;
      }
      if (vi >= len - keepRecent || age[vi]! < trimAge) {
        contents.push(row.content);
        continue;
      }
      const cand = candidateBody(row);
      if (!cand) {
        contents.push(row.content);
        continue;
      }
      if (cand.kind === 'assistant') parsedByIndex.set(vi, cand.parsed);
      if (
        cand.body.length >= CHUNK_SIZE &&
        src &&
        (cand.kind !== 'observation' ||
          (classifyRecallParsed(parsedAt(vi - 1)) === null &&
            !isPinnedObservation(visible, vi, parsedAt(vi - 1))))
      ) {
        const hint =
          cand.kind === 'observation'
            ? hintForObservation(visible, vi, parsedAt(vi - 1))
            : cand.kind === 'assistant'
              ? hintFromAction(cand.parsed)
              : hintForUser(cand.body);
        const ref = await this.cache.offload(ctx.workDir, cand.body, hint);
        const content = stubContent(cand, ref, hint);
        this.stubs.set(src, { content, fcId: fcIdFromStub(content) });
        contents.push(content);
        continue;
      }
      contents.push(row.content);
    }

    // 带桩视图（索引对齐，丢弃判定前的回取扫描域）。
    const stubbedView: LlmMessage[] = [
      ...visible.slice(0, base),
      ...contents.map((c, k) => ({ ...visible[base + k]!, content: c })),
    ];

    // micro-compact 规则：步数门（视图 loop 段 Observation 行，标记除外）→ 满龄桩 + 窗外 + 未被回取 → 丢弃。
    const micro = context?.microCompact;
    const drop = new Set<number>();
    if (micro) {
      const stepThreshold =
        micro.stepThreshold ?? DEFAULT_COMPACT_STEP_THRESHOLD;
      const compactAge = micro.age ?? DEFAULT_COMPACT_AGE;
      let steps = 0;
      for (let vi = base; vi < len; vi++) {
        const row = visible[vi]!;
        if (
          vi !== markerViewIdx &&
          row.role === Role.USER &&
          row.content.startsWith(OBSERVATION_PREFIX)
        )
          steps++;
      }
      if (steps >= stepThreshold) {
        for (let vi = base; vi < len; vi++) {
          if (vi >= len - keepRecent) break;
          const row = visible[vi]!;
          const content = contents[vi - base]!;
          if (
            row.role !== Role.USER ||
            !row.content.startsWith(OBSERVATION_PREFIX)
          )
            continue;
          if (!content.includes(OFFLOADED_MARK)) continue;
          if (age[vi]! < compactAge) continue;
          const fcId = this.stubs.get(sourceOf(vi)!)?.fcId;
          if (fcId && this.recalledInView(stubbedView, vi, fcId)) continue;
          drop.add(vi);
        }
      }
    }

    const messages: LlmMessage[] = [...visible.slice(0, base)];
    let dropped = 0;
    for (let vi = base; vi < len; vi++) {
      if (drop.has(vi)) {
        dropped++;
        continue;
      }
      messages.push({ ...visible[vi]!, content: contents[vi - base]! });
    }

    const tokens = estimateTokens(messages);
    this.lastTokens = tokens;
    this.lastLen = list.length;

    const stubbedDelta = this.stubs.size - this.prevStubbed;
    const droppedDelta = dropped - this.prevDropped;
    this.prevStubbed = this.stubs.size;
    this.prevDropped = dropped;

    // 遥测由知情人塑形，loop 直发——trim → micro-compact → 超窗（stages 时代的事件序）。
    const events: RunEvent[] = [];
    if (stubbedDelta > 0) {
      events.push({
        type: 'hook',
        hookId: 'trim',
        summary: `trimmed ${stubbedDelta} aged message(s) to hint stubs`,
        data: {
          usage: { used: tokens, total: total ?? 0 },
          trimmed: stubbedDelta,
        },
      });
    }
    if (droppedDelta > 0) {
      events.push({
        type: 'hook',
        hookId: 'micro-compact',
        summary: `dropped ${droppedDelta} aged tool-result stub(s)`,
        data: { usage: { used: 0, total: total ?? 0 }, dropped: droppedDelta },
      });
    }
    let overflow: RunView['overflow'];
    if (total && tokens > total) {
      const seedFills = messages.length - 1 < base;
      const reason = seedFills
        ? "the conversation seed already fills the model's context window"
        : "the conversation already fills the model's context window";
      const text = overflowMessage(reason);
      this.logger.error(
        `unrecoverable overflow (run ${ctx.runId}): ${tokens} > ${total} (${reason})`,
      );
      events.push({
        type: 'hook',
        hookId: 'window-check',
        summary: 'unrecoverable overflow (context fills window)',
        data: { usage: { used: tokens, total } },
      });
      events.push({ type: 'text_chunk', content: text });
      overflow = { seedFills, text };
    }

    return { messages, tokens, total, overflow, events };
  }

  async *afterObservation(
    ctx: AgentRunContext,
  ): AsyncGenerator<RunEvent, void> {
    const total = this.modelRegistry.resolveContextSize(
      ctx.config.runtimeConfig,
    );
    const foldCfg = ctx.config.runtimeConfig.context?.runFold;

    // fold 先行（标记追加），loop_usage 用折叠后视图——还原 stages 时代事件序 fold → loop_usage。
    if (total && foldCfg && !ctx.signal.aborted) {
      const appended = ctx.messages.slice(this.lastLen);
      const est = this.lastTokens + estimateTokens(appended);
      if (est > total * foldCfg.threshold) {
        yield* this.maybeFold(ctx, total, foldCfg, est);
      }
    }

    if (!total) return;
    const used =
      this.lastLen === ctx.messages.length
        ? this.lastTokens
        : this.lastTokens + estimateTokens(ctx.messages.slice(this.lastLen));
    this.lastTokens = used;
    this.lastLen = ctx.messages.length;
    yield { type: 'loop_usage', used, total };
  }

  // 该桩之后的视图行是否有 bash 命令引用其 fc 句柄（回取过 → 仍在用，保留）。
  private recalledInView(
    view: LlmMessage[],
    vi: number,
    fcId: string,
  ): boolean {
    for (let j = view.length - 1; j > vi; j--) {
      const parsed = parseAssistantAt(view, j);
      if (parsed?.tool !== ToolIds.BASH) continue;
      const cmd = (parsed.input as { command?: unknown }).command;
      if (typeof cmd === 'string' && cmd.includes(fcId)) return true;
    }
    return false;
  }

  /** fold v2：追加标记行（不 splice）。输入 = [旧标记作 prior] + 上标记后至 len-keep 的轮次减 pinned 对。 */
  private async *maybeFold(
    ctx: AgentRunContext,
    total: number,
    cfg: {
      threshold: number;
      windowSize: number;
      keepRecent: number;
      modelId?: string;
    },
    estTokens: number,
  ): AsyncGenerator<RunEvent, void> {
    const list = ctx.messages;
    const latest = this.markers.at(-1);
    // 区域起点 = 上折可见起点：上折保留的近窗轮次与旧标记都会被下一折吸收（滚动折叠）。
    const regionStart = latest ? latest.visibleFrom : ctx.base;
    const regionEnd = list.length - cfg.keepRecent;
    if (list.length - ctx.base <= cfg.keepRecent || regionEnd <= regionStart)
      return;

    const foldable: LlmMessage[] = [];
    const pinnedNew: number[] = [];
    for (let i = regionStart; i < regionEnd; i++) {
      if (isPinnedObservation(list, i)) {
        if (i > regionStart && foldable.length > 0) {
          foldable.pop();
          pinnedNew.push(i - 1);
        }
        pinnedNew.push(i);
        continue;
      }
      foldable.push(list[i]!);
    }
    if (foldable.length === 0) {
      this.logger.debug(
        `fold skipped (run ${ctx.runId}): older region all pinned`,
      );
      return;
    }

    const input = foldable;
    let recap: string;
    try {
      recap = await fold({
        llm: this.llm,
        messages: input,
        windowSize: cfg.windowSize,
        signal: ctx.signal,
        prompt: SNAPSHOT_PROMPT,
        modelId: cfg.modelId ?? ctx.config.runtimeConfig.model?.modelId,
      });
    } catch (err) {
      this.logger.warn(
        `fold failed (run ${ctx.runId}): ${(err as Error)?.message ?? err}`,
      );
      return;
    }
    if (!recap) {
      this.logger.warn(
        `fold returned empty (run ${ctx.runId}), view unchanged`,
      );
      return;
    }

    const marker: LlmMessage = {
      role: Role.USER,
      content: `Observation: [earlier steps in this turn — summarized]\n${recap}`,
    };
    this.markers.push({
      msg: marker,
      index: list.length,
      visibleFrom: regionEnd,
    });
    this.pinnedCarry.push(...pinnedNew);
    list.push(marker);

    const view = await this.project(ctx);
    this.logger.info(
      `folded (run ${ctx.runId}): ${foldable.length} rows → snapshot, ${estTokens}→${view.tokens} tokens`,
    );
    yield {
      type: 'hook',
      hookId: 'run-fold',
      summary: 'compacted turn history',
      data: { usage: { used: view.tokens, total } },
    };
    yield { type: 'snapshot', content: recap };
  }
}
