import { Module, Scope, type InjectionToken } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';
import { DocumentModule } from '@/server/modules/document/document.module';
import { HumanInputController } from './human-input.controller';
import { AgentController } from './agent.controller';
import { SttController } from './stt.controller';
import { AgentRunHandler } from './application/event/agent-run.handler';
import { ConversationDisposedHandler } from './application/event/conversation-disposed.handler';
import { CancelRunHandler } from './application/event/cancel-run.handler';
import { AGENT_PROMPT_PORT, AGENT_TOOL_CATALOG_PORT } from './agent.di-tokens';
import { AgentRunExecutor } from './application/service/agent-run-executor';
import { BackgroundTaskRegistry } from './application/service/background-task-registry';
import { AgentService } from './application/service/agent.service';
import { SkillService } from './application/service/skill.service';
import { ToolService } from './application/service/tool.service';
import { HOOK_TYPES } from './application/hooks/registry';
import { STAGE_TYPES } from './application/stages';
import { createTool, toolIdOf } from './application/tools/register-tool';
import { TOOL_REGISTRY } from './implementations/tools/registry';
import { ToolIds } from '@/shared/constants';
import {
  AGENT_RUN_REPOSITORY,
  CACHE_PORT,
  AUTHORIZATION_PORT,
} from './agent.di-tokens';
import { AgentRunRepository } from './infrastructure/persistence/agent-run.repository';
import { CacheProvider } from './infrastructure/cache.provider';
import { AuthorizationProvider } from './infrastructure/authorization.provider';
import { WORKSPACE_PORT } from '@/server/infrastructure/workspace/workspace.port';
import { DOCUMENT_REPOSITORY } from '@/server/modules/document/document.di-tokens';

// 工具构造依赖接线表（createTool 经 useFactory 定参注入，esbuild 无 paramtypes 故显式）
const TOOL_DEPS: Partial<Record<string, InjectionToken[]>> = {
  [ToolIds.CALL_SUBAGENTS]: [AgentRunExecutor, AgentService],
  [ToolIds.BASH]: [BackgroundTaskRegistry],
  [ToolIds.SKILL_CALL]: [SkillService],
  [ToolIds.LIST_TOOLS]: [ToolService, SkillService],
  [ToolIds.DOCUMENT_SEARCH]: [DOCUMENT_REPOSITORY, ToolService],
  [ToolIds.DOCUMENT_STORE]: [DOCUMENT_REPOSITORY, WORKSPACE_PORT, ToolService],
  [ToolIds.FILE_EDIT]: [WORKSPACE_PORT, ToolService],
  [ToolIds.DOCUMENT_METADATA_EXTRACT]: [WORKSPACE_PORT],
};

@Module({
  imports: [CqrsModule, DocumentModule],
  controllers: [HumanInputController, AgentController, SttController],
  providers: [
    AgentRunRepository,
    { provide: AGENT_RUN_REPOSITORY, useExisting: AgentRunRepository },
    CacheProvider,
    { provide: CACHE_PORT, useExisting: CacheProvider },
    AuthorizationProvider,
    { provide: AUTHORIZATION_PORT, useExisting: AuthorizationProvider },
    SkillService,
    ToolService,
    AgentService,
    AgentRunExecutor,
    BackgroundTaskRegistry,
    // per-run 瞬态：executor 经 ModuleRef 每次 get 新建（跨 tick 私有状态内聚实例字段）
    ...HOOK_TYPES.map(T => ({
      provide: T,
      useClass: T,
      scope: Scope.TRANSIENT,
    })),
    ...STAGE_TYPES.map(T => ({
      provide: T,
      useClass: T,
      scope: Scope.TRANSIENT,
    })),
    // 工具实例：静态 registry 生成 string-token providers（LLM 运行期按 id 寻址）
    ...TOOL_REGISTRY.map(({ clazz, config }) => {
      const deps = TOOL_DEPS[toolIdOf(clazz)] ?? [];
      return {
        provide: toolIdOf(clazz),
        useFactory: (...resolved: unknown[]) =>
          createTool(clazz, config, resolved),
        inject: deps,
      };
    }),
    AgentRunHandler,
    CancelRunHandler,
    ConversationDisposedHandler,
    { provide: AGENT_PROMPT_PORT, useExisting: AgentService },
    { provide: AGENT_TOOL_CATALOG_PORT, useExisting: ToolService },
  ],
  exports: [
    AGENT_RUN_REPOSITORY,
    AGENT_PROMPT_PORT,
    AGENT_TOOL_CATALOG_PORT,
    SkillService,
  ],
})
export class AgentModule {}
