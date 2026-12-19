import type {
  ConversationEvent,
  ToolResultPayload,
} from '@/shared/types/conversation-event';
import { LEDGER_CAPS, type LedgerCaps } from '@/server/shared/context/budget';

// 执行账本:被覆盖区间内工具执行的结构化汇总。纯函数,每次从完整日志重算(不累加上一次的账本),有界。
// 原料是 tool_result 行上的 digest:cmd + exitCode 记为一次命令,path + op 记为一次文件操作,其余按工具计数。

interface Tally {
  ok: number;
  failed: number;
}

export function buildLedger(
  events: readonly ConversationEvent[],
  beforeSeq: number,
  caps: LedgerCaps = LEDGER_CAPS,
): string {
  const files = new Map<string, { op: string; count: number }>();
  const commands: Tally = { ok: 0, failed: 0 };
  const failures: string[] = [];
  const others = new Map<string, Tally>();

  for (const e of events) {
    if (e.seq >= beforeSeq) break;
    if (e.type !== 'tool_result') continue;
    const { tool, digest } = e.payload as ToolResultPayload;
    const cmd = digest?.cmd;
    if (typeof cmd === 'string') {
      // 工具自己没报错、但命令以非零码退出,同样算一次失败
      const exit =
        typeof digest?.exitCode === 'number' ? digest.exitCode : null;
      const failed = digest?.failed === true || (exit !== null && exit !== 0);
      if (failed) {
        commands.failed++;
        failures.push(`\`${cmd}\`${exit !== null ? ` (exit ${exit})` : ''}`);
      } else commands.ok++;
    } else if (typeof digest?.path === 'string') {
      const entry = files.get(digest.path);
      if (entry) entry.count++;
      else {
        files.set(digest.path, {
          op: typeof digest.op === 'string' ? digest.op : 'edit',
          count: 1,
        });
      }
    } else {
      const name = tool ?? 'unknown';
      const tally = others.get(name) ?? { ok: 0, failed: 0 };
      if (digest?.failed === true) tally.failed++;
      else tally.ok++;
      others.set(name, tally);
    }
  }

  const lines: string[] = [];
  const entries = [...files];
  if (entries.length > 0) {
    const ops = [...new Set(entries.map(([, file]) => file.op))].join('/');
    const shown = entries
      .slice(0, caps.filePaths)
      .map(([path, file]) =>
        file.count > 1 ? `${path} ×${file.count}` : path,
      );
    const more =
      entries.length > caps.filePaths
        ? ` (+${entries.length - caps.filePaths} more)`
        : '';
    lines.push(`- files (${ops}): ${shown.join(', ')}${more}`);
  }
  const run = commands.ok + commands.failed;
  if (run > 0) {
    const failed = commands.failed
      ? `, ${commands.failed} failed${
          failures.length
            ? ` — ${failures.slice(-caps.failedCommands).join('; ')}`
            : ''
        }`
      : '';
    lines.push(`- commands: ${run} run${failed}`);
  }
  if (others.size > 0) {
    lines.push(
      `- ${[...others]
        .slice(0, caps.otherTools)
        .map(
          ([name, tally]) =>
            `${name} ×${tally.ok + tally.failed}${tally.failed ? ` (${tally.failed} failed)` : ''}`,
        )
        .join('; ')}`,
    );
  }
  return lines.join('\n');
}
