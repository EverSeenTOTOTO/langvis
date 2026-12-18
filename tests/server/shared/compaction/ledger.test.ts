import { beforeEach, describe, it, expect } from 'vitest';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import { buildLedger } from '@/server/shared/compaction/ledger';

// 执行账本:只读 tool_result 行上的结构化摘要——cmd/exitCode 记为命令,path/op 记为文件操作,其余按工具计数。

let seq = 0;
beforeEach(() => {
  seq = 0;
});
const result = (
  tool: string,
  digest?: Record<string, string | number | boolean>,
) =>
  ({
    id: `evt_${++seq}`,
    conversationId: 'conv_1',
    seq,
    type: 'tool_result',
    runId: null,
    payload: { observation: '…', tool, ...(digest && { digest }) },
    at: new Date(0),
  }) as ConversationEvent;

describe('buildLedger', () => {
  it('命令:总数与失败数;非零退出码也算失败,失败逐条列出命令与退出码', () => {
    const ledger = buildLedger(
      [
        result('bash', { cmd: 'ls', exitCode: 0 }),
        result('bash', { cmd: 'pnpm test', exitCode: 1 }),
        result('bash', { cmd: 'npm run build', failed: true }),
      ],
      99,
    );
    expect(ledger).toBe(
      '- commands: 3 run, 2 failed — `pnpm test` (exit 1); `npm run build`',
    );
  });

  it('文件:同一路径累计次数;账本里只列路径,不带上次操作的输出', () => {
    const ledger = buildLedger(
      [
        result('file_edit', { path: 'a.ts', op: 'edit' }),
        result('file_edit', { path: 'a.ts', op: 'edit' }),
        result('write_file', { path: 'b.ts', op: 'create' }),
      ],
      99,
    );
    expect(ledger).toBe('- files (edit/create): a.ts ×2, b.ts');
  });

  it('其余工具按工具名计数,失败单列;没有摘要的行也计入', () => {
    const ledger = buildLedger(
      [
        result('web_fetch'),
        result('web_fetch'),
        result('document_search', { failed: true }),
      ],
      99,
    );
    expect(ledger).toBe('- web_fetch ×2; document_search ×1 (1 failed)');
  });

  it('只统计 cut 之前的行;区间里没有工具执行 → 空串(不占 summary 的位置)', () => {
    const rows = [
      result('bash', { cmd: 'ls', exitCode: 0 }),
      result('bash', { cmd: 'rm -rf x', exitCode: 1 }),
    ];
    expect(buildLedger(rows, 2)).toBe('- commands: 1 run');
    expect(buildLedger(rows, 1)).toBe('');
  });

  it('有界:失败命令只留最近 15 条', () => {
    const rows = Array.from({ length: 20 }, (_, i) =>
      result('bash', { cmd: `c${i}`, exitCode: 1 }),
    );
    const ledger = buildLedger(rows, 99);
    expect(ledger).toContain('20 run, 20 failed');
    expect(ledger).toContain('`c19`');
    expect(ledger).not.toContain('`c4`');
    expect(ledger).toContain('`c5`');
  });
});
