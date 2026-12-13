import type {
  AssistantOutputPayload,
  AssistantPartialPayload,
  ConversationEvent,
  TurnEndedPayload,
  UserInputPayload,
} from '@/shared/types/conversation-event';
import type { JobStatus } from '@/shared/types/job';

// 气泡快照的读时投影：同一份事件日志 → 用户看到的时间线。与模型视图（view.ts）是两个读模型，
// summary 行不影响这里——用户看到的历史永远是完整的。

/** 计入"在途产出"的行：有了它们说明该轮次的生成正在进行。 */
const RUN_ROW_TYPES = new Set([
  'assistant_output',
  'tool_result',
  'run_snapshot',
]);

const payloadOf = <T>(e: ConversationEvent): T => e.payload as T;

interface TurnSpan {
  input: ConversationEvent;
  /** user_input 之后、下一 turn 之前的全部行（轮次/快照/半截/终态）。 */
  rows: ConversationEvent[];
  /** 最新 attempt 的终态；无 = 该 attempt 在途。 */
  ended: ConversationEvent | null;
  /** 当前 attempt 的 job id（最新 turn_ended 的 jobId；在途时取终态后首个带 runId 的行）。 */
  runId: string | null;
  /** 终态之后出现的作业行——在途 attempt 的产出。 */
  liveRows: ConversationEvent[];
}

function groupIntoTurns(events: ConversationEvent[]): TurnSpan[] {
  const turns: TurnSpan[] = [];
  let current: TurnSpan | undefined;
  const close = () => {
    if (!current) return;
    const endedIdx = current.rows.findLastIndex(e => e.type === 'turn_ended');
    current.ended = endedIdx >= 0 ? current.rows[endedIdx]! : null;
    current.liveRows = current.rows.slice(endedIdx + 1);
    current.runId = current.liveRows.some(e => RUN_ROW_TYPES.has(e.type))
      ? (current.liveRows.find(e => e.runId)?.runId ??
        (current.ended?.payload as TurnEndedPayload | undefined)?.jobId ??
        null)
      : ((current.ended?.payload as TurnEndedPayload | undefined)?.jobId ??
        null);
    turns.push(current);
  };
  for (const e of events) {
    if (e.type === 'user_input') {
      close();
      current = { input: e, rows: [], ended: null, runId: null, liveRows: [] };
      continue;
    }
    // summary 行与旧快照行只是模型视图的路标：不切断轮次，也不产生气泡
    if (e.type === 'compact' || e.type === 'run_snapshot') continue;
    current?.rows.push(e);
  }
  close();
  return turns;
}

// 日志里有 user_input 而无终态 = 作业已认领、正在生成（刚起跑时还没有产出行）。
const turnStatus = (turn: TurnSpan): JobStatus =>
  (turn.ended?.payload as TurnEndedPayload | undefined)?.status ?? 'running';

export interface Bubble {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: Date;
  /** user 气泡：仅在 turn 在途时带（running；排队中的由作业表投影为 pending）；assistant 气泡：attempt 终态。 */
  status?: JobStatus;
  /** assistant 气泡由半截文本构成（生成被中断/失败/取消）。 */
  partial?: boolean;
}

export interface BubbleOpts {
  /** 气泡显示纯文本——conv 侧注入信封解包(response_user <message> 取文)，默认恒等。 */
  unwrap?: (content: string) => string;
}

// 气泡快照（全量时间线）。在途 turn 只出 user 气泡：assistant 侧由流渲染（不重叠）。
export function projectBubbles(
  events: ConversationEvent[],
  opts: BubbleOpts = {},
): Bubble[] {
  const unwrap = opts.unwrap ?? (c => c);
  const bubbles: Bubble[] = [];
  for (const turn of groupIntoTurns(events)) {
    const status = turnStatus(turn);
    const input = payloadOf<UserInputPayload>(turn.input);
    bubbles.push({
      id: turn.input.id,
      role: 'user',
      content: input.content,
      createdAt: turn.input.at,
      ...(status === 'running' ? { status } : {}),
    });
    if (status === 'running') continue;

    const outputs = turn.rows.filter(
      e => e.type === 'assistant_output' && e.runId === turn.runId,
    );
    const last = outputs[outputs.length - 1];
    if (status === 'completed' && last) {
      bubbles.push({
        id: last.id,
        role: 'assistant',
        content: unwrap(payloadOf<AssistantOutputPayload>(last).content),
        createdAt: last.at,
        status,
      });
      continue;
    }
    const partial = turn.rows.findLast(
      e => e.type === 'assistant_partial' && e.runId === turn.runId,
    );
    const reason = (turn.ended?.payload as TurnEndedPayload | undefined)
      ?.reason;
    const content = partial
      ? payloadOf<AssistantPartialPayload>(partial).content
      : reason;
    if (!content) continue;
    bubbles.push({
      id: (partial ?? turn.ended)!.id,
      role: 'assistant',
      content,
      createdAt: (partial ?? turn.ended)!.at,
      status,
      ...(partial && { partial: true }),
    });
  }
  return bubbles;
}

/** turn 锚点（rewind/truncate）：user_input 事件，新→旧。 */
export function projectTurns(events: ConversationEvent[]) {
  return events
    .filter(e => e.type === 'user_input')
    .map(e => ({
      messageId: e.id,
      createdAt: e.at,
      userPreview: payloadOf<UserInputPayload>(e).content.slice(0, 120),
    }))
    .reverse();
}
