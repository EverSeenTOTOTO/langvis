import { Module, Scope } from '@nestjs/common';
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
import {
  AGENT_RUN_REPOSITORY,
  CACHE_PORT,
  AUTHORIZATION_PORT,
} from './agent.di-tokens';
import { AgentRunRepository } from './infrastructure/persistence/agent-run.repository';
import type { Tool } from './domain/model/tool.base';
import { CacheProvider } from './infrastructure/cache.provider';
import { AuthorizationProvider } from './infrastructure/authorization.provider';

// 工具构造依赖接线表（createTool 经 useFactory 定参注入，esbuild 无 paramtypes 故显式）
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
    // 工具:类自注册(Nest 经构造器 @Inject 元数据解析依赖,单一事实源=构造器),
    // string-token 工厂只做 createTool 收尾(config/id/logger)——LLM 运行期按 id 寻址。
    ...TOOL_REGISTRY.map(({ clazz }) => clazz),
    ...TOOL_REGISTRY.map(({ clazz, config }) => ({
      provide: toolIdOf(clazz),
      useFactory: (instance: Tool) => createTool(instance, config),
      inject: [clazz],
    })),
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
