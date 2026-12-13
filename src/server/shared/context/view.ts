import { Role, type LlmMessage } from '@/shared/types/entities';
import type {
  AssistantOutputPayload,
  AssistantPartialPayload,
  CompactPayload,
  ConversationEvent,
  ToolResultPayload,
  TurnEndedPayload,
  UserInputPayload,
} from '@/shared/types/conversation-event';
import { PINNED_TOOLS } from '@/shared/constants';

// 模型视图：日志 → 这一刻发给模型的消息列表。纯函数、只读——压缩只是往日志追加 summary 行，这里据它决定渲染范围。
// 轮内、轮间、子 agent 用同一个函数；在途轮次就是"最近一轮"，不需要模式开关。

export interface ContextViewOptions {
  /** 视图开头永不折叠的常驻部分：只有 system prompt。 */
  prefix: readonly LlmMessage[];
  // 垫在视图末尾的不落库内容：易变的会话环境、后台任务的未读输出。
  // 放末尾而不是前缀——前缀变一个 token，服务商对整段历史的缓存就作废。
  trailer?: readonly LlmMessage[];
}

/** 最近若干轮留全过程（在途的那轮和它前一轮）；更早的只留提问和最终回答。 */
export const FULL_DETAIL_TURNS = 2;

/** 单行 → 模型消息；不进模型视图的行（turn_ended、summary 行等）→ null。 */
export function renderRow(event: ConversationEvent): LlmMessage | null {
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
    default:
      return null;
  }
}

function renderRows(event: ConversationEvent): LlmMessage[] {
  const message = renderRow(event);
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

/** 被覆盖区间里的 pinned 工具结果：每个工具留最近一次，按 seq 升序。 */
function pinnedBefore(
  events: readonly ConversationEvent[],
  cut: number,
): ConversationEvent[] {
  const seen = new Set<string>();
  const kept: ConversationEvent[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.seq >= cut || e.type !== 'tool_result') continue;
    const tool = (e.payload as ToolResultPayload).tool;
    if (!tool || !PINNED_TOOLS.has(tool) || seen.has(tool)) continue;
    seen.add(tool);
    kept.push(e);
  }
  return kept.reverse();
}

// 视图 = prefix ─ 最新 summary ─ pinned 行 ─ cut 之后的行(按轮次规则渲染)─ trailer。
// 压缩点之间只追加:cut 不变、已完成的轮次渲染不变,只有末尾在长。
export function projectContext(
  events: readonly ConversationEvent[],
  opts: ContextViewOptions,
): LlmMessage[] {
  const out: LlmMessage[] = [...opts.prefix];
  const cut = coveredBefore(events);
  let summary: ConversationEvent | undefined;
  for (const e of events) if (e.type === 'compact') summary = e;

  if (summary) {
    out.push({
      role: Role.USER,
      content: (summary.payload as CompactPayload).content,
    });
  }
  for (const e of pinnedBefore(events, cut)) out.push(...renderRows(e));

  // cut 之后的行按轮次归组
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
  const fullFrom = Math.max(0, visible.length - FULL_DETAIL_TURNS);
  visible.forEach((turn, i) => {
    // 提问行已被覆盖的轮次不再渲染提问——原文在 summary 头部
    if (turn.input && turn.input.seq >= cut) {
      out.push(...renderRows(turn.input));
    }
    if (i >= fullFrom) {
      for (const row of turn.rows) out.push(...renderRows(row));
      return;
    }
    // 更早的轮次只留最终回答；没有产出的轮次给出终态说明
    const last = turn.rows
      .filter(
        e => e.type === 'assistant_output' || e.type === 'assistant_partial',
      )
      .at(-1);
    if (last) {
      out.push(...renderRows(last));
    } else if (turn.ended) {
      const { status, reason } = turn.ended.payload as TurnEndedPayload;
      if (status !== 'completed') {
        out.push({
          role: Role.ASSIST,
          content: `[Generation ${status}${reason ? `: ${reason}` : ''}]`,
        });
      }
    }
  });

  out.push(...(opts.trailer ?? []));
  return out;
}
