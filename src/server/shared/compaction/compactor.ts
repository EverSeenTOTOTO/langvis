import { Role, type LlmMessage } from '@/shared/types/entities';
import type { LlmPort } from '@/server/shared/llm.port';
import type { Prompt } from '@/server/shared/prompt';
import { estimateTokens } from '@/server/utils/estimateTokens';

export interface CompactOptions {
  /** 要折叠的视图部分（已按模型所见渲染）。 */
  messages: LlmMessage[];
  /** 单次压缩调用的输入预算（token 估算）；超出则对半递归。 */
  budgetTokens: number;
  signal: AbortSignal;
  /** Prompt 模板：须含 "History" 段。 */
  prompt: Prompt;
  /** 压缩模型；缺省由 LLM 端口回退默认 chat。 */
  modelId?: string;
  /** LLM 端口由调用方注入（纯内核，不做服务定位）。 */
  llm: LlmPort;
}

function formatHistory(messages: LlmMessage[]): string {
  return messages.map(m => `[${m.role}]: ${m.content}`).join('\n\n');
}

/** 一次 LLM 调用；结果去首尾空白。 */
async function compactOnce(opts: CompactOptions): Promise<string> {
  const content = await opts.llm.chatContent(
    opts.modelId,
    {
      messages: [
        {
          role: Role.USER,
          content: opts.prompt
            .with('History', formatHistory(opts.messages))
            .build(),
        },
      ],
      temperature: 0,
    },
    opts.signal,
  );
  return content.trim();
}

// compact 原语：把一段历史折成一份快照。预算内一次调用；超预算对半递归——前半的快照作为 [previous snapshot] 前置进后半的输入，快照 prompt 本就支持整合既有快照。
export async function compact(opts: CompactOptions): Promise<string> {
  const { messages, budgetTokens } = opts;
  if (messages.length === 0) return '';
  if (messages.length === 1 || estimateTokens(messages) <= budgetTokens) {
    return compactOnce(opts);
  }

  const mid = Math.ceil(messages.length / 2);
  const head = await compact({ ...opts, messages: messages.slice(0, mid) });
  const carry: LlmMessage[] = head
    ? [{ role: Role.USER, content: `[previous snapshot]: ${head}` }]
    : [];
  const rest = messages.slice(mid);
  // 右半只剩一条就直接压:再对半只会让"快照套快照"越滚越长,永不收敛。
  if (rest.length === 1) {
    return (
      (await compactOnce({ ...opts, messages: [...carry, ...rest] })) || head
    );
  }
  const tail = await compact({
    ...opts,
    messages: [...carry, ...rest],
  });
  return tail || head;
}
