import type { LlmMessage } from '@/shared/types/entities';
import { Role } from '@/shared/types/entities';
import type {
  AssistantOutputPayload,
  ContentPayload,
  ConversationEvent,
  RunEndedPayload,
  ToolResultPayload,
  UserInputPayload,
} from '@/shared/types/conversation-event';
import { estimateTokens } from '@/server/utils/estimateTokens';

// 事件日志上的统一读时装配:同一份类型化事件 → LLM 上下文 / 气泡 / turn 锚点;策略全部读时,
// 日志永不改写。子 run 事件(parentRunId 非空)对会话层不可见,在此统一排除。

export interface AssemblerOpts {
  contextSize?: number;
}

/** 轮次明细预算:最后一个带轮次的 run 全量纳入,超出整 run 降 summary。有快照只算 [快照+其后轮次]。 */
const DETAIL_BUDGET_RATIO = 0.5;

const visible = (events: ConversationEvent[]) =>
  events.filter(e => !e.parentRunId);

const latestCompactSeq = (events: ConversationEvent[]): number | null => {
  let seq: number | null = null;
  for (const e of events) if (e.type === 'compact') seq = e.seq;
  return seq;
};

interface TurnSpan {
  input: ConversationEvent;
  rows: ConversationEvent[];
  runId: string | null;
}

/** turn = user_input 起至下一 user_input/compact 的可见事件跨度。 */
function groupIntoTurns(events: ConversationEvent[]): TurnSpan[] {
  const turns: TurnSpan[] = [];
  let current: TurnSpan | undefined;
  for (const e of events) {
    if (e.type === 'user_input') {
      if (current) turns.push(current);
      current = { input: e, rows: [], runId: null };
      continue;
    }
    if (e.type === 'compact') {
      if (current) turns.push(current);
      current = undefined;
      continue;
    }
    if (!current) continue;
    current.rows.push(e);
    if (e.type === 'run_started' && e.runId) current.runId = e.runId;
  }
  if (current) turns.push(current);
  return turns;
}

const roundRows = (turn: TurnSpan) =>
  turn.rows.filter(
    e => e.type === 'assistant_output' || e.type === 'tool_result',
  );

const latestSnapshotSeq = (turn: TurnSpan, runId: string): number | null => {
  let seq: number | null = null;
  for (const e of turn.rows)
    if (e.type === 'run_snapshot' && e.runId === runId) seq = e.seq;
  return seq;
};

const toLlm = (e: ConversationEvent): LlmMessage =>
  e.type === 'assistant_output'
    ? {
        role: Role.ASSIST,
        content: (e.payload as AssistantOutputPayload).content,
        raw: true,
      }
    : {
        role: Role.USER,
        content: (e.payload as ToolResultPayload).observation,
      };

/** 选出可全量展开轮次明细的 run(最新优先,超预算即止);返回该 run 的 [快照+其后轮次]。 */
function pickDetail(
  turns: TurnSpan[],
  contextSize: number,
): { turn: TurnSpan; rows: ConversationEvent[] } | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    if (!turn.runId) continue;
    const rounds = roundRows(turn).filter(e => e.runId === turn.runId);
    if (rounds.length === 0) continue;
    const snapSeq = latestSnapshotSeq(turn, turn.runId);
    const detail = snapSeq
      ? [
          turn.rows.find(e => e.type === 'run_snapshot' && e.seq === snapSeq)!,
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

// 跨轮 LLM 上下文:context → 最新 compact(覆盖其前历史)→ 其后 turn。末 run 预算内 detail 视图
// (轮次逐字);其余 summary 视图——终稿恒信封原文(raw 免二次包装),空转降级终态 reason。
export function assembleContext(
  events: ConversationEvent[],
  opts: AssemblerOpts = {},
): LlmMessage[] {
  const vis = visible(events);
  const out: LlmMessage[] = [];

  for (const e of vis) {
    if (e.type === 'context')
      out.push({
        role: Role.USER,
        content: (e.payload as ContentPayload).content,
      });
  }

  const compactSeq = latestCompactSeq(vis);
  const tail = compactSeq ? vis.filter(e => e.seq > compactSeq) : vis;
  if (compactSeq) {
    const compact = vis.find(e => e.seq === compactSeq)!;
    out.push({
      role: Role.USER,
      content: (compact.payload as ContentPayload).content,
    });
  }

  const turns = groupIntoTurns(tail);
  const detail = opts.contextSize
    ? pickDetail(turns, opts.contextSize)
    : undefined;

  for (const turn of turns) {
    const isDetail = detail && detail.turn === turn;
    const input = turn.input.payload as UserInputPayload;
    out.push({ role: Role.USER, content: input.content });
    if (input.files) out.push({ role: Role.USER, content: input.files });

    if (isDetail) {
      for (const e of detail.rows) {
        if (e.type === 'run_snapshot')
          out.push({
            role: Role.USER,
            content: (e.payload as ContentPayload).content,
          });
        else out.push(toLlm(e));
      }
      continue;
    }

    // summary 视图:终稿 = 末条 assistant_output 解信封;无则终态 reason。
    const outputs = turn.rows.filter(
      e =>
        e.type === 'assistant_output' &&
        (!turn.runId || e.runId === turn.runId),
    );
    if (outputs.length > 0) {
      out.push({
        role: Role.ASSIST,
        content: (
          outputs[outputs.length - 1]!.payload as AssistantOutputPayload
        ).content,
        raw: true,
      });
    } else {
      const ended = turn.rows.find(e => e.type === 'run_ended');
      if (ended)
        out.push({
          role: Role.ASSIST,
          content:
            (ended.payload as RunEndedPayload).reason ??
            'Generation interrupted',
        });
    }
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
  // base 覆盖 system+today+context 前缀(context 事件天然在日志头部,seed 内前缀连续)。
  const prefixLen =
    2 + events.filter(e => !e.parentRunId && e.type === 'context').length;
  return { messages, base: prefixLen };
}

export interface Bubble {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: Date;
}

export interface BubbleOpts {
  /** 气泡显示纯文本——conv 侧注入信封解包(response_user <message> 取文),默认恒等。 */
  unwrap?: (content: string) => string;
}

/** 气泡投影(messages GET 读模型,全量时间线——compact 只影响 LLM 上下文不影响气泡)。 */
export function projectBubbles(
  events: ConversationEvent[],
  opts: BubbleOpts = {},
): Bubble[] {
  const unwrap = opts.unwrap ?? (c => c);
  const vis = visible(events);
  const bubbles: Bubble[] = [];
  const turns = groupIntoTurns(vis);

  for (const turn of turns) {
    const input = turn.input.payload as UserInputPayload;
    bubbles.push({
      id: turn.input.id,
      role: 'user',
      content: input.content,
      createdAt: turn.input.at,
    });
    const outputs = turn.rows.filter(
      e =>
        e.type === 'assistant_output' &&
        (!turn.runId || e.runId === turn.runId),
    );
    const last = outputs[outputs.length - 1];
    if (last) {
      bubbles.push({
        id: last.id,
        role: 'assistant',
        content: unwrap((last.payload as AssistantOutputPayload).content),
        createdAt: last.at,
      });
    } else {
      const ended = turn.rows.find(e => e.type === 'run_ended');
      if (ended)
        bubbles.push({
          id: ended.id,
          role: 'assistant',
          content:
            (ended.payload as RunEndedPayload).reason ??
            'Generation interrupted',
          createdAt: ended.at,
        });
    }
  }
  return bubbles;
}

/** turn 锚点(rewind/truncate):user_input 事件,新→旧。 */
export function projectTurns(events: ConversationEvent[]) {
  return visible(events)
    .filter(e => e.type === 'user_input')
    .map(e => ({
      messageId: e.id,
      createdAt: e.at,
      userPreview: (e.payload as UserInputPayload).content.slice(0, 120),
    }))
    .reverse();
}
