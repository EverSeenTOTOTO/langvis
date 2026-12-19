import { Inject, Injectable } from '@nestjs/common';
import type { AgentEnginePort } from '@/server/modules/agent/contracts';
import { AgentRunExecutor } from './agent-run-executor';
import { BackgroundTaskRegistry } from './background-task-registry';
import { signals } from '@/server/shared/signal';
import { TraceContext } from '@/server/utils/trace-context';

// 引擎适配面:executor(执行/取消/HITL)+ 后台任务注册表(进程内)经一个端口对外。
@Injectable()
export class AgentEngine implements AgentEnginePort {
  constructor(
    @Inject(AgentRunExecutor) private readonly executor: AgentRunExecutor,
    @Inject(BackgroundTaskRegistry)
    private readonly backgroundTasks: BackgroundTaskRegistry,
  ) {}

  launch(params: Parameters<AgentRunExecutor['launch']>[0]) {
    return this.executor.launch(params);
  }

  cancel(runId: string, reason: string): boolean {
    return this.executor.cancel(runId, reason);
  }

  submitInput(
    runId: string,
    data: unknown,
    action: 'submit' | 'cancel',
    requestId?: string,
  ): 'not_found' | 'already_submitted' | 'success' {
    const target = this.executor.resolveInputTarget(runId, requestId);
    if (!target) return 'not_found';
    // 运行记录据此标 ask_user 调用行的「谁答的」；跨实例时控制请求在持有实例发出，userId 可能缺席。
    signals.emit('hitl.submitted', {
      runId: target.runId,
      userId: TraceContext.get()?.userId ?? null,
      action,
    });
    return target.submitInput(data as never, action);
  }

  inputStatus(runId: string, requestId?: string) {
    return (
      this.executor.resolveInputTarget(runId, requestId)?.inputStatus() ?? null
    );
  }

  disposeConversationBackgroundTasks(conversationId: string): void {
    this.backgroundTasks.disposeConversation(conversationId);
  }

  disposeAllBackgroundTasks(): void {
    this.backgroundTasks.disposeAll();
  }
}
