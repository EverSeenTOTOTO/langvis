import type {
  ConversationEvent,
  UserInputPayload,
} from '@/shared/types/conversation-event';

// summary 行的内容拼装（纯函数）：确定性的部分由代码写——用户提问原文 + 归档指引；
// 状态快照由模型写（compact()）。提问原文每次从完整日志重新抽取，反复压缩也不会走样。

/** 单条提问的保留上限（字符）：超出保首尾。 */
export const ASK_CAP_CHARS = 2000;
/** 提问原文整段上限（字符）：超出保首尾、中间省略并注明。 */
export const ASKS_TOTAL_CAP_CHARS = 16_000;
const ASK_HEAD_CHARS = 1500;

function clip(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const tail = cap - ASK_HEAD_CHARS;
  return `${text.slice(0, ASK_HEAD_CHARS)}\n…(truncated)…\n${text.slice(-tail)}`;
}

/** seq < beforeSeq 的全部用户提问（逐字、按时间序）。 */
export function verbatimAsks(
  events: readonly ConversationEvent[],
  beforeSeq: number,
): string[] {
  const asks: string[] = [];
  for (const e of events) {
    if (e.seq >= beforeSeq) break;
    if (e.type !== 'user_input') continue;
    asks.push(clip((e.payload as UserInputPayload).content, ASK_CAP_CHARS));
  }
  return fitTotal(asks);
}

/** 整段封顶：放不下就保首尾，中间换成一行省略说明。 */
function fitTotal(asks: string[]): string[] {
  const total = asks.reduce((n, a) => n + a.length, 0);
  if (total <= ASKS_TOTAL_CAP_CHARS) return asks;

  const half = ASKS_TOTAL_CAP_CHARS / 2;
  const head: string[] = [];
  let used = 0;
  for (const ask of asks) {
    if (used + ask.length > half) break;
    head.push(ask);
    used += ask.length;
  }
  const tail: string[] = [];
  used = 0;
  for (let i = asks.length - 1; i >= head.length; i--) {
    const ask = asks[i]!;
    if (used + ask.length > half) break;
    tail.unshift(ask);
    used += ask.length;
  }
  const omitted = asks.length - head.length - tail.length;
  return [
    ...head,
    `(… ${omitted} request(s) omitted here — their full text is in the archive below)`,
    ...tail,
  ];
}

/** summary 行内容：提问原文 + 已加载资源 + 执行账本 + 状态快照 + 归档指引。 */
export function buildSummaryContent(opts: {
  asks: string[];
  snapshot: string;
  archivePath?: string;
  /** 已加载资源清单（代码生成）：哪些全文仍在、哪些需要重新加载。 */
  resources?: string;
  /** 执行账本（代码生成）：动过哪些文件、跑过哪些命令及结果。 */
  ledger?: string;
}): string {
  const asks = opts.asks.map((ask, i) => `${i + 1}. ${ask}`).join('\n\n');
  const archive = opts.archivePath
    ? `Full text of the compacted part is saved at ${opts.archivePath} (relative to your workDir; bash cwd=workDir). Look up details on demand: rg -n "<keyword>" -C3 ${opts.archivePath}. Do NOT cat the whole file.`
    : 'The compacted part is no longer available verbatim.';
  const sections = [
    ['User requests (verbatim, chronological)', asks],
    ['Loaded resources', opts.resources],
    ['Execution ledger', opts.ledger],
    ['State snapshot', opts.snapshot],
    ['Archive', archive],
  ].filter(([, body]) => body);
  return `[compacted history — earlier context was summarized; the user's own requests are kept verbatim below]

${sections.map(([title, body]) => `## ${title}\n${body}`).join('\n\n')}`;
}
