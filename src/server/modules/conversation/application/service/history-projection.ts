import type { LlmMessage, Message, MessageKind } from '@/shared/types/entities';
import { Role } from '@/shared/entities/Message';
import { estimateTokens } from '@/server/utils/estimateTokens';

/** 选择性重构截断保留头部字符数（保提问意图 / 元信息，弃冗长正文）。投影读取时按此截断已重构消息。 */
export const RECONSTRUCTED_HEAD_CHARS = 512;
const RECONSTRUCTED_TAIL_MARKER =
  '\n[…truncated: earlier message body omitted to fit context…]\n';

/** 已重构（meta.reconstructed）的 USER 消息：投影/折叠读取时只取头部 + 省略标记，原正文留库不改。 */
export function reconstructedContent(msg: Message): string {
  if (!msg.meta?.reconstructed) return msg.content;
  if (msg.content.length <= RECONSTRUCTED_HEAD_CHARS) return msg.content;
  return `${msg.content.slice(0, RECONSTRUCTED_HEAD_CHARS)}${RECONSTRUCTED_TAIL_MARKER}`;
}

export function toLlmMessages(messages: Message[]): LlmMessage[] {
  return messages.map(m => ({
    role: m.role,
    content: reconstructedContent(m),
  }));
}

/** 压缩摘要 C：role=USER, meta.kind='compact'（与 'context' 并列的脚手架判别键）。 */
export function isCompactionSummary(message: Message): boolean {
  return (message.meta?.kind as MessageKind | undefined) === 'compact';
}

// 找最后一个压缩摘要 C（滚动折叠下仅"最新且 end≤当前"有效），位置即覆盖终点。
export function findLatestCompactionSummary(messages: Message[]): {
  summary: Message | null;
  index: number;
} {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isCompactionSummary(messages[i])) {
      return { summary: messages[i], index: i };
    }
  }
  return { summary: null, index: -1 };
}

// ── turn 分组与轮次明细（append-only 日志的读时投影核心）──

const isRunRound = (m: Message) =>
  m.meta?.kind === 'run_action' || m.meta?.kind === 'run_observation';

const roundToLlm = (m: Message): LlmMessage =>
  m.meta?.kind === 'run_action'
    ? { role: 'assistant', content: m.content, raw: true }
    : { role: 'user', content: m.content };

/** 轮次明细预算：最后一个带轮次行的 run 全量纳入，超出即整 run 降 summary（不做部分截取）。 */
const DETAIL_BUDGET_RATIO = 0.5;

/** turn 边界 = 无 kind 的 user 行；其余行（files / 占位 / 轮次工件）归当前 turn。system 行由前缀负责。 */
function groupTailIntoTurns(tail: Message[]): Message[][] {
  const turns: Message[][] = [];
  let current: Message[] | undefined;
  for (const msg of tail) {
    if (msg.role === Role.SYSTEM) continue;
    if (msg.role === Role.USER && !msg.meta?.kind) {
      if (current) turns.push(current);
      current = [msg];
    } else {
      (current ??= []).push(msg);
    }
  }
  if (current) turns.push(current);
  return turns;
}

/** 选出可全量展开轮次明细的 run（最新者优先，超预算即止）。有快照时预算只算 [快照+其后轮次]。 */
function pickDetailRun(
  turns: Message[][],
  contextSize: number,
): string | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    const placeholder = turn.find(m => m.role === Role.ASSIST && !m.meta?.kind);
    const rounds = turn.filter(isRunRound);
    if (!placeholder?.agentRunId || rounds.length === 0) continue;
    const snap = latestSnapshot(turn);
    const detail = snap
      ? [snap, ...rounds.filter(r => (r.seq ?? 0) > (snap.seq ?? 0))]
      : rounds;
    return estimateTokens(detail.map(snap ? detailLlm : roundToLlm)) <=
      contextSize * DETAIL_BUDGET_RATIO
      ? placeholder.agentRunId
      : undefined;
  }
  return undefined;
}

function latestSnapshot(turn: Message[]): Message | undefined {
  let last: Message | undefined;
  for (const m of turn)
    if ((m.meta?.kind as MessageKind | undefined) === 'run_snapshot') last = m;
  return last;
}

const detailLlm = (m: Message): LlmMessage =>
  m.meta?.kind === 'run_action'
    ? roundToLlm(m)
    : { role: 'user', content: m.content };

// 投影有效历史为 LLM 上下文：system + 会话上下文 → C 之后的 tail。末 run 预算内 → detail 视图
// （轮次逐字、占位行跳过——终稿已在末轮信封内）；其余 turn → summary 视图（占位行终稿内容）。
export function projectToLlmMessages(
  messages: Message[],
  contextSize?: number,
): LlmMessage[] {
  const out: LlmMessage[] = [];

  for (const msg of messages) {
    if (msg.role === Role.SYSTEM) {
      out.push({ role: 'system', content: msg.content });
    } else if (
      msg.role === Role.USER &&
      (msg.meta?.kind as MessageKind | undefined) === 'context'
    ) {
      out.push({ role: 'user', content: msg.content });
    }
  }

  out.push(...projectTailToLlmMessages(messages, contextSize));
  return out;
}

/** C 之后 tail 的投影（含 C 自身作首行）——种子装配、conv 折叠与用量共用的同一读路径。 */
export function projectTailToLlmMessages(
  messages: Message[],
  contextSize?: number,
): LlmMessage[] {
  const { summary, index } = findLatestCompactionSummary(messages);
  const tail = summary ? messages.slice(index + 1) : messages;
  const out: LlmMessage[] = [];
  if (summary) out.push({ role: 'user', content: summary.content });

  const turns = groupTailIntoTurns(tail);
  const detailRunId = contextSize
    ? pickDetailRun(turns, contextSize)
    : undefined;

  for (const turn of turns) {
    const placeholder = turn.find(m => m.role === Role.ASSIST && !m.meta?.kind);
    const detail =
      !!placeholder?.agentRunId && placeholder.agentRunId === detailRunId;
    const snap = detail ? latestSnapshot(turn) : undefined;

    for (const msg of turn) {
      const kind = msg.meta?.kind as MessageKind | undefined;
      if (kind === 'files') {
        out.push({ role: 'user', content: msg.content });
        continue;
      }
      if (kind === 'run_snapshot') {
        // detail 视图取最新快照作前缀（其前轮次已被折叠吸收）；其余快照跳过。
        if (msg === snap) out.push({ role: 'user', content: msg.content });
        continue;
      }
      if (detail && (kind === 'run_action' || kind === 'run_observation')) {
        if (snap && (msg.seq ?? 0) <= (snap.seq ?? 0)) continue;
        out.push(roundToLlm(msg));
        continue;
      }
      if (kind) continue;
      if (detail && msg.role === Role.ASSIST) continue;
      out.push({
        role: msg.role as LlmMessage['role'],
        content: reconstructedContent(msg),
      });
    }
  }

  return out;
}
