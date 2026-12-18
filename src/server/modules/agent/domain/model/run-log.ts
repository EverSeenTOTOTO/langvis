import { ToolIds } from '@/shared/constants';
import type {
  AssistantOutputPayload,
  CompactPayload,
  ConversationEvent,
  ResourcePayload,
  ToolResultPayload,
} from '@/shared/types/conversation-event';
import type { RunEvent } from '@/shared/types/events';
import type { ToolRunResult } from '../port/agent-run-context.port';
import { OBSERVATION_PREFIX } from '../offload/offload-stub';

// 日志镜像的写入面：引擎只往镜像末尾追加行，每行对应一个落库工件（运行器把它写进事件日志）。
// 契约：镜像行与落库行一一对应、顺序一致——seq 取"末行 + 1"，与数据库分配的 seq 相同。

/** 引擎可追加的行。 */
export type LogRow =
  | { type: 'assistant_output'; payload: AssistantOutputPayload }
  | { type: 'tool_result'; payload: ToolResultPayload }
  | { type: 'resource'; payload: ResourcePayload }
  | { type: 'compact'; payload: CompactPayload };

/** 该行的落库工件（作业运行器据此持久化）。 */
function artifactOf(row: LogRow): RunEvent {
  switch (row.type) {
    case 'assistant_output':
      return {
        type: 'round',
        content: row.payload.content,
        ...(row.payload.responseId && { responseId: row.payload.responseId }),
      };
    case 'tool_result':
      return {
        type: 'observation',
        content: row.payload.observation,
        ...(row.payload.tool && { tool: row.payload.tool }),
        ...(row.payload.digest && { digest: row.payload.digest }),
      };
    case 'resource':
      return { type: 'resource', handle: row.payload.handle };
    case 'compact':
      return {
        type: 'compact',
        content: row.payload.content,
        cut: row.payload.cut ?? 0,
        ...(row.payload.archivePath && {
          archivePath: row.payload.archivePath,
        }),
      };
  }
}

/** 追加一行到日志镜像，返回它的落库工件。 */
export function appendRow(
  log: ConversationEvent[],
  row: LogRow,
  runId: string,
): RunEvent {
  log.push({
    // id 由落库方分配；镜像行不关心
    id: '',
    conversationId: '',
    seq: (log.at(-1)?.seq ?? 0) + 1,
    type: row.type,
    runId,
    payload: row.payload,
    at: new Date(),
  });
  return artifactOf(row);
}

/** 一次工具执行落成的那一行：load 成功 → 加载记录（已加载过则只回一句提示）；其余 → Observation 回灌（带摘要）。 */
export function resultRow(
  log: ConversationEvent[],
  tool: string,
  result: ToolRunResult,
): LogRow {
  const digest = result.digest;
  if (tool === ToolIds.LOAD && result.status === 'completed') {
    const { handle } = (result.output ?? {}) as { handle?: string };
    if (handle) {
      const loaded = log.some(
        e =>
          e.type === 'resource' &&
          (e.payload as ResourcePayload).handle === handle,
      );
      if (!loaded) return { type: 'resource', payload: { handle } };
      return {
        type: 'tool_result',
        payload: {
          observation: `${OBSERVATION_PREFIX}${handle} is already loaded.\n`,
          tool,
          digest,
        },
      };
    }
  }
  return {
    type: 'tool_result',
    payload: {
      observation: `${OBSERVATION_PREFIX}${result.observation}\n`,
      tool,
      ...(digest && { digest }),
    },
  };
}
