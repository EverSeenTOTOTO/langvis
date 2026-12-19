import { describe, it, expect, vi } from 'vitest';
import { compact } from '@/server/shared/compaction/compactor';
import {
  buildSummaryContent,
  verbatimAsks,
} from '@/server/shared/compaction/summary';
import { estimateTokens } from '@/server/utils/estimateTokens';
import { Role } from '@/shared/types/entities';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import type { LlmMessage } from '@/shared/types/entities';
import { Prompt } from '@/server/shared/prompt';

// estimateTokens 用内容字符数代理(确定性、可控)。
vi.mock('@/server/utils/estimateTokens', () => ({
  estimateTokens: (msgs: { content?: string }[] | undefined) =>
    (msgs ?? []).reduce((s, m) => s + (m?.content?.length ?? 0), 0),
}));

const prompt = Prompt.empty().with('History', '');

function llmReturning(text: string) {
  const chatContent = vi.fn(async (..._args: unknown[]) => text);
  return { llm: { chatContent } as never, chatContent };
}

const msg = (content: string): LlmMessage => ({ role: 'user', content });

describe('compact', () => {
  it('空输入:不调 LLM,返回空串', async () => {
    const { llm, chatContent } = llmReturning('X');
    expect(
      await compact({
        messages: [],
        budgetTokens: 100,
        signal: new AbortController().signal,
        prompt,
        llm,
      }),
    ).toBe('');
    expect(chatContent).not.toHaveBeenCalled();
  });

  it('预算内:一次调用,History 段按 [role]: content 填充;结果去首尾空白', async () => {
    const { llm, chatContent } = llmReturning('  SNAPSHOT\n');
    const out = await compact({
      messages: [msg('a'), { role: 'assistant', content: 'b' }],
      budgetTokens: 100,
      signal: new AbortController().signal,
      prompt,
      modelId: 'm1',
      llm,
    });
    expect(out).toBe('SNAPSHOT');
    expect(chatContent).toHaveBeenCalledTimes(1);
    expect(chatContent.mock.calls[0]![0]).toBe('m1');
    const sent = (chatContent.mock.calls[0]![1] as { messages: LlmMessage[] })
      .messages[0]!.content;
    expect(sent).toContain('[user]: a\n\n[assistant]: b');
  });

  it('超预算:对半递归,前半的快照作为 [previous snapshot] 前置进后半;右半只剩一条时直接压', async () => {
    const seen: string[] = [];
    const chatContent = vi.fn(
      async (_m: unknown, data: { messages: LlmMessage[] }) => {
        const text = data.messages[0]!.content;
        seen.push(text);
        return `S(${text.length})`;
      },
    );
    const out = await compact({
      messages: [msg('aaaa'), msg('bbbb'), msg('cccc'), msg('dddd')],
      budgetTokens: 12, // 每条 4 字符:两条放得下,四条放不下
      signal: new AbortController().signal,
      prompt,
      llm: { chatContent } as never,
    });
    // 前半一次;后半 [carry, c, d] 再对半 → 左 [carry] 一次,右只剩 c 直接压一次;回到顶层的 d 直接压一次
    expect(chatContent).toHaveBeenCalledTimes(4);
    expect(seen[0]).toContain('[user]: aaaa\n\n[user]: bbbb');
    expect(seen.at(-1)).toContain('[previous snapshot]: S(');
    expect(seen.at(-1)).toContain('[user]: dddd');
    expect(out).toBe(`S(${seen.at(-1)!.length})`);
  });

  it('后半快照为空时沿用前半的结果', async () => {
    let call = 0;
    const chatContent = vi.fn(async () => (++call === 1 ? 'HEAD' : '   '));
    const out = await compact({
      messages: [msg('aaaa'), msg('bbbb'), msg('cccc'), msg('dddd')],
      budgetTokens: 12,
      signal: new AbortController().signal,
      prompt,
      llm: { chatContent } as never,
    });
    expect(out).toBe('HEAD');
  });
});

describe('summary 行内容', () => {
  let seq = 0;
  const ask = (content: string): ConversationEvent => ({
    id: `evt_${++seq}`,
    conversationId: 'conv_1',
    seq,
    type: 'user_input',
    runId: null,
    payload: { content, files: null },
    at: new Date(0),
  });
  const other = (): ConversationEvent => ({
    ...ask(''),
    type: 'assistant_output',
    payload: { content: 'x' },
  });

  const tokensOf = (text: string) =>
    estimateTokens([{ role: Role.USER, content: text }]);

  it('提问逐字、按时间序,只取 seq < beforeSeq 的;单条超预算保首尾', () => {
    const events = [
      ask('first'),
      other(),
      ask('y'.repeat(2500)),
      ask('last'),
      ask('after'), // seq 5:不在折叠范围内
    ];
    const asks = verbatimAsks(events, 5, {
      askTokens: 100,
      asksTotalTokens: 10_000,
    });
    expect(asks).toHaveLength(3);
    expect(asks[0]).toBe('first');
    expect(asks[1]).toContain('…(truncated)…');
    expect(tokensOf(asks[1]!)).toBeLessThanOrEqual(130);
    expect(asks[2]).toBe('last');
  });

  it('整段封顶:保首尾,中间换成一行省略说明', () => {
    const events = Array.from({ length: 20 }, (_, i) =>
      ask(`${i}`.padStart(4, 'q').repeat(900)),
    );
    const asks = verbatimAsks(events, Infinity, {
      askTokens: 2000,
      asksTotalTokens: 6000,
    });
    const total = asks.reduce((n, a) => n + tokensOf(a), 0);
    expect(total).toBeLessThanOrEqual(6600);
    expect(asks[0]!.startsWith('qqq0qqq0')).toBe(true);
    expect(asks.at(-1)).toContain('qq19');
    expect(asks.some(a => a.includes('omitted here'))).toBe(true);
  });

  it('拼装:提问原文 + 快照 + 归档指引;没有归档时如实说明', () => {
    const content = buildSummaryContent({
      asks: ['do x'],
      snapshot: '<snapshot>…</snapshot>',
      archivePath: '.langvis/offload/compact__fc_1',
    });
    expect(content).toContain(
      '## User requests (verbatim, chronological)\n1. do x',
    );
    expect(content).toContain('## State snapshot\n<snapshot>…</snapshot>');
    expect(content).toContain(
      'rg -n "<keyword>" -C3 .langvis/offload/compact__fc_1',
    );
    expect(
      buildSummaryContent({ asks: [], snapshot: 'S' }).split('\n').at(-1),
    ).toBe('The compacted part is no longer available verbatim.');
  });
});
