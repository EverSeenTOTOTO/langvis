import { Role, type LlmMessage } from '@/shared/types/entities';
import type {
  AssistantOutputPayload,
  AssistantPartialPayload,
  ContentPayload,
  ConversationEvent,
  TurnEndedPayload,
  ToolResultPayload,
  UserInputPayload,
} from '@/shared/types/conversation-event';
import type { JobStatus } from '@/shared/types/job';
import { estimateTokens } from '@/server/utils/estimateTokens';

// 事件日志上的统一读时装配:同一份类型化事件 → LLM 上下文 / 气泡快照;策略全部读时,日志永不改写。
// turn = user_input 起至下一 user_input/compact(日志按轮次连续:排队消息认领时才入日志),最新 turn_ended 定当前 attempt。

export interface AssemblerOpts {
  contextSize?: number;
}

/** 轮次明细预算:最后一个完成的 run 全量纳入,超出整 run 降 summary。有快照只算 [快照+其后轮次]。 */
const DETAIL_BUDGET_RATIO = 0.5;

const RUN_ROW_TYPES = new Set([
  'assistant_output',
  'tool_result',
  'run_snapshot',
]);

const payloadOf = <T>(e: ConversationEvent): T => e.payload as T;

const latestCompactSeq = (events: ConversationEvent[]): number | null => {
  let seq: number | null = null;
  for (const e of events) if (e.type === 'compact') seq = e.seq;
  return seq;
};

interface TurnSpan {
  input: ConversationEvent;
  /** user_input 之后、下一 turn 之前的全部行(轮次/快照/半截/终态)。 */
  rows: ConversationEvent[];
  /** 最新 attempt 的终态;无 = 该 attempt 在途。 */
  ended: ConversationEvent | null;
  /** 当前 attempt 的 job id(最新 turn_ended 的 jobId;在途时取终态后首个带 runId 的行)。 */
  runId: string | null;
  /** 最新 attempt 尚无终态(在途)。 */
  inFlight: boolean;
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
    current.inFlight = current.liveRows.some(e => RUN_ROW_TYPES.has(e.type));
    current.runId = current.inFlight
      ? (current.liveRows.find(e => e.runId)?.runId ?? null)
      : ((current.ended?.payload as TurnEndedPayload | undefined)?.jobId ??
        null);
    turns.push(current);
  };
  for (const e of events) {
    if (e.type === 'user_input') {
      close();
      current = {
        input: e,
        rows: [],
        ended: null,
        runId: null,
        inFlight: false,
        liveRows: [],
      };
      continue;
    }
    if (e.type === 'compact') {
      close();
      current = undefined;
      continue;
    }
    current?.rows.push(e);
  }
  close();
  return turns;
}

// 日志里有 user_input 而无终态 = 作业已认领、正在生成(刚起跑时还没有产出行)。
const turnStatus = (turn: TurnSpan): JobStatus =>
  (turn.ended?.payload as TurnEndedPayload | undefined)?.status ?? 'running';

const roundsOf = (turn: TurnSpan) =>
  turn.rows.filter(
    e =>
      e.runId === turn.runId &&
      (e.type === 'assistant_output' || e.type === 'tool_result'),
  );

const toLlm = (e: ConversationEvent): LlmMessage =>
  e.type === 'assistant_output'
    ? {
        role: Role.ASSIST,
        content: payloadOf<AssistantOutputPayload>(e).content,
        raw: true,
      }
    : { role: Role.USER, content: payloadOf<ToolResultPayload>(e).observation };

/** 选出可全量展开轮次明细的已完成 turn(最新优先,超预算即止);返回 [快照+其后轮次]。 */
function pickDetail(
  turns: TurnSpan[],
  contextSize: number,
): { turn: TurnSpan; rows: ConversationEvent[] } | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    if (turnStatus(turn) !== 'completed' || !turn.runId) continue;
    const rounds = roundsOf(turn);
    if (rounds.length === 0) continue;
    const snapSeq = turn.rows.findLast(
      e => e.type === 'run_snapshot' && e.runId === turn.runId,
    )?.seq;
    const detail = snapSeq
      ? [
          turn.rows.find(e => e.seq === snapSeq)!,
          ...rounds.filter(e => e.seq > snapSeq),
        ]
      : rounds;
    return estimateTokens(detail.map(toLlm)) <=
      contextSize * DETAIL_BUDGET_RATIO
      ? { turn, rows: detail }
      : undefined;
  }
  return undefined;
}

// 跨轮 LLM 上下文:context → 最新 compact(覆盖其前历史)→ 其后 turn。已完成 turn:末 run 预算内 detail
// 视图(轮次逐字),否则 summary(末轮信封原文,raw 免二次包装);未完成 turn:半截文本,否则终态原因。
export function assembleContext(
  events: ConversationEvent[],
  opts: AssemblerOpts = {},
): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const e of events) {
    if (e.type === 'context') {
      out.push({
        role: Role.USER,
        content: payloadOf<ContentPayload>(e).content,
      });
    }
  }

  const compactSeq = latestCompactSeq(events);
  const tail = compactSeq ? events.filter(e => e.seq > compactSeq) : events;
  if (compactSeq) {
    const compact = events.find(e => e.seq === compactSeq)!;
    out.push({
      role: Role.USER,
      content: payloadOf<ContentPayload>(compact).content,
    });
  }

  const turns = groupIntoTurns(tail);
  const detail = opts.contextSize
    ? pickDetail(turns, opts.contextSize)
    : undefined;

  for (const turn of turns) {
    const input = payloadOf<UserInputPayload>(turn.input);
    out.push({ role: Role.USER, content: input.content });
    if (input.files) out.push({ role: Role.USER, content: input.files });

    const status = turnStatus(turn);
    // 在途 turn:只带用户输入(其产出在流里,尚未成为历史)。
    if (status === 'running') continue;

    if (detail && detail.turn === turn) {
      for (const e of detail.rows) {
        out.push(
          e.type === 'run_snapshot'
            ? { role: Role.USER, content: payloadOf<ContentPayload>(e).content }
            : toLlm(e),
        );
      }
      continue;
    }

    if (status === 'completed') {
      const outputs = turn.rows.filter(
        e => e.type === 'assistant_output' && e.runId === turn.runId,
      );
      const last = outputs[outputs.length - 1];
      if (last) {
        out.push({
          role: Role.ASSIST,
          content: payloadOf<AssistantOutputPayload>(last).content,
          raw: true,
        });
      }
      continue;
    }

    // failed / interrupted / cancelled:保留半截;没有则给模型一条明确的终态说明。
    const partial = turn.rows.findLast(
      e => e.type === 'assistant_partial' && e.runId === turn.runId,
    );
    const reason = (turn.ended?.payload as TurnEndedPayload | undefined)
      ?.reason;
    out.push({
      role: Role.ASSIST,
      content: partial
        ? payloadOf<AssistantPartialPayload>(partial).content
        : `[Generation ${status}${reason ? `: ${reason}` : ''}]`,
    });
  }

  return out;
}

/** 种子装配(agent 侧):system + <today> 前缀(base 覆盖) + 会话投影。 */
export function assembleSeed(
  events: ConversationEvent[],
  opts: AssemblerOpts & { systemPrompt: string; today: string },
): { messages: LlmMessage[]; base: number } {
  const context = assembleContext(events, opts);
  const messages: LlmMessage[] = [
    { role: Role.SYSTEM, content: opts.systemPrompt },
    { role: Role.USER, content: `<today>${opts.today}</today>` },
    ...context,
  ];
  // base 覆盖 system + today + context 前缀(context 事件天然在日志头部,seed 内前缀连续)。
  const prefixLen = 2 + events.filter(e => e.type === 'context').length;
  return { messages, base: prefixLen };
}

export interface Bubble {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: Date;
  /** user 气泡:仅在 turn 在途时带(running;排队中的由作业表投影为 pending);assistant 气泡:attempt 终态。 */
  status?: JobStatus;
  /** assistant 气泡由半截文本构成(生成被中断/失败/取消)。 */
  partial?: boolean;
}

export interface BubbleOpts {
  /** 气泡显示纯文本——conv 侧注入信封解包(response_user <message> 取文),默认恒等。 */
  unwrap?: (content: string) => string;
}

// 气泡快照(全量时间线——compact 只影响 LLM 上下文)。在途 turn 只出 user 气泡:assistant 侧由流渲染(不重叠)。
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

/** turn 锚点(rewind/truncate):user_input 事件,新→旧。 */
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
