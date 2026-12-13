import { ToolIds } from '@/shared/constants';
import type { ParsedAction } from '@/server/modules/agent/domain/port/agent-run-context.port';
import type { CachedReference } from '@/server/modules/agent/domain/port/cache.port';

export const OBSERVATION_PREFIX = 'Observation: ';
export const OFFLOADED_MARK = '[offloaded to file';

/** 桩里保留的头部预览长度：够模型判断内容性质，又不至于把上下文吃掉。 */
export const HEAD_PREVIEW = 1536;

/** 落盘指引：路径 + 体积 + 取用方式（按需 rg/sed 回查，不要整读）。 */
export function offloadMarker(stub: CachedReference, hint: string): string {
  const file = stub.$cached;
  return `${OFFLOADED_MARK} ${file}] ${hint ? `(${hint}) ` : ''}size=${stub.$size}B
The full content is saved as ${file} in your workDir (bash cwd=workDir). Search on demand: rg -n "<keyword>" -C3 ${file}; for a contiguous range use sed -n "<range>" ${file}. Do NOT cat the whole file.`;
}

/** 写入时限流后的 observation：头部预览 + 落盘指引；untrusted 正文的标签保持平衡（预览在内、指引在外）。 */
export function cappedObservation(
  body: string,
  stub: CachedReference,
  hint: string,
  untrusted: boolean,
): string {
  const preview =
    body.length <= HEAD_PREVIEW
      ? body
      : `${body.slice(0, HEAD_PREVIEW)}\n…(truncated)`;
  const marker = offloadMarker(stub, hint);
  return untrusted
    ? `<untrusted_content>\n${preview}\n</untrusted_content>\n${marker}`
    : `${preview}\n${marker}`;
}

// 动作 → 落盘文件名里的语义 hint：tool + 首个 scalar 入参；bash 取命令动词。
export function hintFromAction(parsed: ParsedAction): string {
  const { tool, input } = parsed;
  if (tool === ToolIds.BASH) {
    const cmd = (input as { command?: unknown }).command;
    const verb = typeof cmd === 'string' ? cmd.trim().split(/\s+/)[0]! : '';
    return verb ? `${tool}-${verb}` : tool;
  }
  const scalar = firstScalar(input);
  return scalar ? `${tool}-${scalar}` : tool;
}

function firstScalar(input: Record<string, unknown>): string | null {
  for (const v of Object.values(input)) {
    if (typeof v === 'string' && v.length > 0) return v.slice(0, 32);
    if (typeof v === 'number') return String(v);
  }
  return null;
}
