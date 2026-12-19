import { Role } from '@/shared/types/entities';
import type {
  ConversationEvent,
  UserInputPayload,
} from '@/shared/types/conversation-event';
import type { ContextBudget } from '@/server/shared/context/budget';
import { estimateTokens } from '@/server/utils/estimateTokens';

// summary 行的内容拼装（纯函数）：提问原文与归档指引由代码写（原文每次从完整日志重抽，反复压缩也不走样），快照由模型写。
// 各项上限随模型窗口推导（contextBudget），这里只按预算截断。

type AskBudget = Pick<ContextBudget, 'askTokens' | 'asksTotalTokens'>;

const tokensOf = (text: string) =>
  estimateTokens([{ role: Role.USER, content: text }]);

/** seq < beforeSeq 的全部用户提问（逐字、按时间序）；单条与整段都按预算截首尾。 */
export function verbatimAsks(
  events: readonly ConversationEvent[],
  beforeSeq: number,
  budget: AskBudget,
): string[] {
  const asks: string[] = [];
  for (const e of events) {
    if (e.seq >= beforeSeq) break;
    if (e.type !== 'user_input') continue;
    asks.push(clip((e.payload as UserInputPayload).content, budget.askTokens));
  }
  return fitTotal(asks, budget.asksTotalTokens);
}

/** 单条超预算：保前四分之三与尾四分之一，中间省略。 */
function clip(text: string, capTokens: number): string {
  const total = tokensOf(text);
  if (total <= capTokens) return text;
  const charsPerToken = text.length / total;
  const head = Math.round(capTokens * 0.75 * charsPerToken);
  const tail = Math.round(capTokens * 0.25 * charsPerToken);
  return `${text.slice(0, head)}\n…(truncated)…\n${text.slice(text.length - tail)}`;
}

/** 整段封顶：放不下就保首尾，中间换成一行省略说明。 */
function fitTotal(asks: string[], capTokens: number): string[] {
  const tokens = asks.map(tokensOf);
  const total = tokens.reduce((n, t) => n + t, 0);
  if (total <= capTokens) return asks;

  const half = capTokens / 2;
  const head: string[] = [];
  let used = 0;
  for (let i = 0; i < asks.length; i++) {
    if (used + tokens[i]! > half) break;
    head.push(asks[i]!);
    used += tokens[i]!;
  }
  const tail: string[] = [];
  used = 0;
  for (let i = asks.length - 1; i >= head.length; i--) {
    if (used + tokens[i]! > half) break;
    tail.unshift(asks[i]!);
    used += tokens[i]!;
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
