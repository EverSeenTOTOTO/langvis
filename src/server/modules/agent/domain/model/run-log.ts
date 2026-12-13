import type {
  AssistantOutputPayload,
  CompactPayload,
  ConversationEvent,
  ToolResultPayload,
} from '@/shared/types/conversation-event';
import type { RunEvent } from '@/shared/types/events';

// 日志镜像的写入面：引擎只往镜像末尾追加行，每行对应一个落库工件（运行器把它写进事件日志）。
// 契约：镜像行与落库行一一对应、顺序一致——seq 取"末行 + 1"，与数据库分配的 seq 相同。

/** 引擎可追加的行。 */
export type LogRow =
  | { type: 'assistant_output'; payload: AssistantOutputPayload }
  | { type: 'tool_result'; payload: ToolResultPayload }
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
      };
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
