import type { EnrichedEvent } from '@/shared/types/events';
import type { LaunchParams } from './agent-run-context.port';

export type InputSubmitResult = 'not_found' | 'already_submitted' | 'success';

// agent 引擎对外的唯一能力面:作业脊柱(job 模块)经 AGENT_ENGINE 消费——只驱动执行,不持久化。
export interface AgentEnginePort {
  /** 驱动一次 run;runId == jobId。产出全部富化事件(含落库工件 round/observation/snapshot),以终态事件收尾。 */
  launch(params: LaunchParams): AsyncGenerator<EnrichedEvent>;
  /** 取消本实例持有的 run;不在本实例或已终态 → false。 */
  cancel(runId: string, reason: string): boolean;
  /** HITL 提交(仅对在本实例等待输入的 run 有效)；requestId 指向子 agent 上报的请求。 */
  submitInput(
    runId: string,
    data: unknown,
    action: 'submit' | 'cancel',
    requestId?: string,
  ): InputSubmitResult;
  inputStatus(
    runId: string,
    requestId?: string,
  ): {
    exists: boolean;
    submitted: boolean;
    message: string;
    schema: unknown;
  } | null;
  /** 清理本实例上该会话的后台任务(rewind/截断/空闲回收)。 */
  disposeConversationBackgroundTasks(conversationId: string): void;
  /** 关停:杀掉本实例全部后台任务进程组。 */
  disposeAllBackgroundTasks(): void;
}
