import { estimateTokens } from '@/server/utils/estimateTokens';
import { projectContext } from './view';

// 上下文用量（状态条）：只量日志行，不含 system 前缀。
// 压缩阈值量的是完整视图（含前缀）——前缀越大，条到阈值时的读数越低。
export function contextUsage(
  events: Parameters<typeof projectContext>[0],
  contextSize: number,
): { used: number; total: number } {
  return {
    used: estimateTokens(projectContext(events, { prefix: [] })),
    total: contextSize,
  };
}
