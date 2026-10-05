import { Global, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { DatabaseService } from './database/database.service';
import { AuthService } from '../modules/user/infrastructure/auth.service';
import { LlmProvider } from './llm/llm.provider';
import { ModelRegistryService } from './model-registry.service';
import { MODEL_REGISTRY_PORT } from './model-registry.port';
import { WorkspaceService } from './workspace/workspace.service';
import { WORKSPACE_PORT } from './workspace/workspace.port';
import { WorkspaceLocalStore } from './workspace/workspace-local-store';
import { TerminalServer } from '../terminal/terminal.server';
import { SsrMountHook } from '../middleware/ssr-mount.hook';
import { VectorIndexInitializer } from './database/vector-index-initializer';
import { TRANSACTION_PORT } from './database/transaction.port';
import { LLM_PORT } from './llm/llm.tokens';
import { AUTH_PORT } from '../modules/user/user.di-tokens';
import { HttpExceptionFilter } from '../filters/http-exception.filter';
import { AuthGuard } from '../guards/auth.guard';

// 基础设施模块（全局）：跨 BC 端口绑定 + 全局 filter/guard;声明序即 onModuleInit 序(DB 最先,关停池最后)。
// 对外只导出 port token——具体类不出模块(绕 port 即违 architecture.md 铁律 2)。
@Global()
@Module({
  providers: [
    DatabaseService,
    { provide: TRANSACTION_PORT, useExisting: DatabaseService },
    VectorIndexInitializer,
    AuthService,
    { provide: AUTH_PORT, useExisting: AuthService },
    LlmProvider,
    { provide: LLM_PORT, useExisting: LlmProvider },
    ModelRegistryService,
    { provide: MODEL_REGISTRY_PORT, useExisting: ModelRegistryService },
    WorkspaceLocalStore,
    WorkspaceService,
    { provide: WORKSPACE_PORT, useExisting: WorkspaceService },
    TerminalServer,
    SsrMountHook,
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
  exports: [
    DatabaseService,
    TRANSACTION_PORT,
    AUTH_PORT,
    LLM_PORT,
    MODEL_REGISTRY_PORT,
    WORKSPACE_PORT,
    WorkspaceLocalStore,
    TerminalServer,
    SsrMountHook,
  ],
})
export class InfraModule {}
