import { Inject, Injectable } from '@nestjs/common';
import type { AgentEnginePort } from '@/server/modules/agent/contracts';
import { AgentRunExecutor } from './agent-run-executor';
import { BackgroundTaskRegistry } from './background-task-registry';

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
    return (
      this.executor
        .resolveInputTarget(runId, requestId)
        ?.submitInput(data as never, action) ?? 'not_found'
    );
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
