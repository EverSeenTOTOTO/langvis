import { Role, type LlmMessage } from '@/shared/types/entities';
import type {
  AssistantOutputPayload,
  AssistantPartialPayload,
  CompactPayload,
  ConversationEvent,
  ResourcePayload,
  ToolResultPayload,
  TurnEndedPayload,
  UserInputPayload,
} from '@/shared/types/conversation-event';
import { estimateTokens } from '@/server/utils/estimateTokens';

// 模型视图：日志 → 这一刻发给模型的消息列表。纯函数、只读——压缩只是往日志追加 summary 行，这里据它决定渲染范围。
// 轮内、轮间、子 agent 用同一个函数；在途轮次就是"最近一轮"，不需要模式开关。

/** 已加载资源：句柄 → 正文（渲染时现取），外加保留区的 token 预算。 */
export interface ResourceView {
  resolve(handle: string): string | undefined;
  budgetTokens: number;
}

export interface ContextViewOptions {
  /** 视图开头永不折叠的常驻部分：规则段 + 固定段。 */
  prefix: readonly LlmMessage[];
  // 垫在视图末尾的不落库内容：易变的会话环境、后台任务的未读输出。
  // 放末尾而不是前缀——前缀变一个 token，服务商对整段历史的缓存就作废。
  trailer?: readonly LlmMessage[];
  resources?: ResourceView;
}

type Resolve = (handle: string) => string | undefined;

/** 最近若干轮留全过程（在途的那轮和它前一轮）；更早的只留提问和最终回答。 */
export const FULL_DETAIL_TURNS = 2;

/** 已加载资源的全文块；资源已不存在（技能被删）时留一行说明。 */
function loadedBlock(handle: string, resolve?: Resolve): string {
  const content = resolve?.(handle);
  return content
    ? `Loaded ${handle}\n\n${content}`
    : `Loaded ${handle}\n\n[no longer available]`;
}

/** 单行 → 模型消息；不进模型视图的行（turn_ended、summary 行等）→ null。 */
export function renderRow(
  event: ConversationEvent,
  resolve?: Resolve,
): LlmMessage | null {
  const payload = event.payload;
  switch (event.type) {
    case 'user_input':
      return {
        role: Role.USER,
        content: (payload as UserInputPayload).content,
      };
    case 'assistant_output':
      return {
        role: Role.ASSIST,
        content: (payload as AssistantOutputPayload).content,
        raw: true,
      };
    case 'assistant_partial':
      return {
        role: Role.ASSIST,
        content: (payload as AssistantPartialPayload).content,
      };
    case 'tool_result':
      return {
        role: Role.USER,
        content: (payload as ToolResultPayload).observation,
      };
    case 'resource':
      return {
        role: Role.USER,
        content: loadedBlock((payload as ResourcePayload).handle, resolve),
      };
    default:
      return null;
  }
}

function renderRows(event: ConversationEvent, resolve?: Resolve): LlmMessage[] {
  const message = renderRow(event, resolve);
  if (!message) return [];
  const files =
    event.type === 'user_input'
      ? (event.payload as UserInputPayload).files
      : null;
  return files ? [message, { role: Role.USER, content: files }] : [message];
}

/** 最新 summary 行声明的渲染起点：它之前（seq 更小）的行都被覆盖。没有 summary → 全部渲染。 */
export function coveredBefore(events: readonly ConversationEvent[]): number {
  let seq: number | null = null;
  let cut: number | undefined;
  for (const e of events) {
    if (e.type !== 'compact') continue;
    seq = e.seq;
    cut = (e.payload as CompactPayload).cut;
  }
  if (seq === null) return Number.NEGATIVE_INFINITY;
  return cut ?? seq + 1;
}

interface TurnSlice {
  /** 提问行;日志在第一个提问之前就有可见行时（子 agent 的 run）为 null。 */
  input: ConversationEvent | null;
  /** 归属本轮的全部行（含 turn_ended，渲染时自会跳过）。 */
  rows: ConversationEvent[];
  ended: ConversationEvent | null;
}

/** cut 之后的行按轮次归组；给出可见轮次与"最近若干轮"的起点下标。 */
function groupTurns(events: readonly ConversationEvent[], cut: number) {
  const turns: TurnSlice[] = [];
  let current: TurnSlice | undefined;
  for (const e of events) {
    if (e.type === 'user_input') {
      current = { input: e, rows: [], ended: null };
      turns.push(current);
      continue;
    }
    // 旧的会话环境行(context)与 summary 行是路标,不属任何轮次
    if (e.type === 'compact' || e.type === 'context' || e.seq < cut) continue;
    // 第一个提问之前的可见行（子 agent 的 run 没有提问行）自成一段
    if (!current) {
      current = { input: null, rows: [], ended: null };
      turns.push(current);
    }
    if (e.type === 'turn_ended') current.ended = e;
    else current.rows.push(e);
  }
  const visible = turns.filter(t => t.input || t.rows.length);
  return { visible, fullFrom: Math.max(0, visible.length - FULL_DETAIL_TURNS) };
}

function renderTurn(
  turn: TurnSlice,
  cut: number,
  fullDetail: boolean,
  out: LlmMessage[],
  resolve?: Resolve,
): void {
  // 提问行已被覆盖的轮次不再渲染提问——原文在 summary 头部
  if (turn.input && turn.input.seq >= cut) {
    out.push(...renderRows(turn.input, resolve));
  }
  if (fullDetail) {
    for (const row of turn.rows) out.push(...renderRows(row, resolve));
    return;
  }
  // 更早的轮次只留最终回答；没有产出的轮次给出终态说明
  const last = turn.rows
    .filter(
      e => e.type === 'assistant_output' || e.type === 'assistant_partial',
    )
    .at(-1);
  if (last) {
    out.push(...renderRows(last, resolve));
  } else if (turn.ended) {
    const { status, reason } = turn.ended.payload as TurnEndedPayload;
    if (status !== 'completed') {
      out.push({
        role: Role.ASSIST,
        content: `[Generation ${status}${reason ? `: ${reason}` : ''}]`,
      });
    }
  }
}

export interface ResourcePlacement {
  /** 全文在保留区里的句柄，按首次加载先后。 */
  kept: string[];
  /** 超出预算被淘汰的句柄；视图里只留一行重新加载提示。 */
  evicted: string[];
}

/** 已加载资源的去向：加载记录还在最近若干轮里的原位渲染；否则进保留区，从最新往回留到预算为止。 */
function placeResources(
  events: readonly ConversationEvent[],
  recentRows: ReadonlySet<ConversationEvent>,
  view: ResourceView | undefined,
): ResourcePlacement & { inPlace: string[] } {
  const latest = new Map<string, ConversationEvent>();
  for (const e of events) {
    if (e.type === 'resource') {
      latest.set((e.payload as ResourcePayload).handle, e);
    }
  }
  const inPlace: string[] = [];
  const candidates: string[] = [];
  for (const [handle, row] of latest) {
    if (view && recentRows.has(row)) inPlace.push(handle);
    else candidates.push(handle);
  }
  if (!view) return { kept: [], evicted: [], inPlace };
  const kept: string[] = [];
  const evicted: string[] = [];
  let used = 0;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const handle = candidates[i]!;
    const cost = estimateTokens([
      { role: Role.USER, content: loadedBlock(handle, view.resolve) },
    ]);
    // 至少留住最新的一份
    if (kept.length === 0 || used + cost <= view.budgetTokens) {
      kept.unshift(handle);
      used += cost;
    } else {
      evicted.unshift(handle);
    }
  }
  return { kept, evicted, inPlace };
}

function keptMessage(
  placement: ResourcePlacement,
  resolve?: Resolve,
): LlmMessage | null {
  if (placement.kept.length === 0 && placement.evicted.length === 0) {
    return null;
  }
  const parts = placement.kept.map(handle => loadedBlock(handle, resolve));
  if (placement.evicted.length > 0) {
    const reloads = placement.evicted
      .map(handle => `load ${handle.replace(':', '=')}`)
      .join(', ');
    parts.push(`(No longer kept in full — reload when needed: ${reloads})`);
  }
  return { role: Role.USER, content: parts.join('\n\n') };
}

/** 已加载资源的去向（压缩痕迹用）：kept = 全文在保留区，其余是原位渲染或已淘汰。cut 缺省取日志里的最新 summary。 */
export function resourcePlacement(
  events: readonly ConversationEvent[],
  opts: ContextViewOptions,
  cut: number = coveredBefore(events),
): ResourcePlacement & { inPlace: string[] } {
  const { visible, fullFrom } = groupTurns(events, cut);
  const recentRows = new Set(visible.slice(fullFrom).flatMap(t => t.rows));
  return placeResources(events, recentRows, opts.resources);
}

// 视图 = prefix ─ 最新 summary ─ 更早的轮次 ─ 保留区 ─ 最近若干轮 ─ trailer。
// 压缩点之间只追加:cut 不变、已完成的轮次渲染不变,只有末尾在长。
export function projectContext(
  events: readonly ConversationEvent[],
  opts: ContextViewOptions,
): LlmMessage[] {
  const out: LlmMessage[] = [...opts.prefix];
  const resolve = opts.resources?.resolve;
  const cut = coveredBefore(events);
  let summary: ConversationEvent | undefined;
  for (const e of events) if (e.type === 'compact') summary = e;

  if (summary) {
    out.push({
      role: Role.USER,
      content: (summary.payload as CompactPayload).content,
    });
  }
  const { visible, fullFrom } = groupTurns(events, cut);
  visible
    .slice(0, fullFrom)
    .forEach(turn => renderTurn(turn, cut, false, out, resolve));
  const recent = visible.slice(fullFrom);
  const placement = placeResources(
    events,
    new Set(recent.flatMap(turn => turn.rows)),
    opts.resources,
  );
  const kept = keptMessage(placement, resolve);
  if (kept) out.push(kept);
  recent.forEach(turn => renderTurn(turn, cut, true, out, resolve));

  out.push(...(opts.trailer ?? []));
  return out;
}
