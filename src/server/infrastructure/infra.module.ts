import { Global, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { DatabaseService } from './database/database.service';
import { AuthService } from '../modules/user/infrastructure/auth.service';
import { LlmProvider } from './llm/llm.provider';
import { ModelRegistryService } from './model-registry/model-registry.service';
import { ModelsController } from './model-registry/models.controller';
import { MODEL_REGISTRY_PORT } from './model-registry/model-registry.port';
import { WorkspaceService } from './workspace/workspace.service';
import { WORKSPACE_PORT } from './workspace/workspace.port';
import { WorkspaceLocalStore } from './workspace/workspace-local-store';
import { TerminalServer } from '../terminal/terminal.server';
import { SsrMountHook } from '../middleware/ssr';
import { VectorIndexInitializer } from './database/vector-index-initializer';
import { TRANSACTION_PORT } from './database/transaction.port';
import { LLM_PORT } from '../shared/llm.port';
import { AUTH_PORT } from '../modules/user/user.di-tokens';
import { HttpExceptionFilter } from '../filters/http-exception.filter';
import { AuthGuard } from '../guards/auth.guard';
import { RedisService } from './redis/redis.service';
import { REDIS_PORT } from './redis/redis.port';
import { HealthController } from './health/health.controller';
import { HealthService } from './health/health.service';
import { KnowledgeRepoService } from './knowledge-repo/knowledge-repo.service';
import { KNOWLEDGE_REPO_PORT } from './knowledge-repo/knowledge-repo.port';
import { ArchiveLock } from './knowledge-repo/archive-lock';
import { BlobStoreService } from './blob-store/blob-store.service';
import { BLOB_PORT } from './blob-store/blob-store.port';
import { ImageAssetsService } from './blob-store/image-assets.service';
import { IMAGE_ASSETS_PORT } from './blob-store/image-assets.port';
import { HEALTH_PORT } from './health/health.port';

// 基础设施模块（全局）：跨 BC 端口绑定 + 全局 filter/guard;声明序即 onModuleInit 序(DB 最先,关停池最后)。
// 对外只导出 port token——具体类不出模块,上层一律经 port 消费。
@Global()
@Module({
  controllers: [HealthController, ModelsController],
  providers: [
    DatabaseService,
    { provide: TRANSACTION_PORT, useExisting: DatabaseService },
    RedisService,
    { provide: REDIS_PORT, useExisting: RedisService },
    HealthService,
    { provide: HEALTH_PORT, useExisting: HealthService },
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
    KnowledgeRepoService,
    { provide: KNOWLEDGE_REPO_PORT, useExisting: KnowledgeRepoService },
    ArchiveLock,
    BlobStoreService,
    { provide: BLOB_PORT, useExisting: BlobStoreService },
    ImageAssetsService,
    { provide: IMAGE_ASSETS_PORT, useExisting: ImageAssetsService },
    TerminalServer,
    SsrMountHook,
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
  exports: [
    DatabaseService,
    TRANSACTION_PORT,
    REDIS_PORT,
    HEALTH_PORT,
    AUTH_PORT,
    LLM_PORT,
    MODEL_REGISTRY_PORT,
    WORKSPACE_PORT,
    KNOWLEDGE_REPO_PORT,
    ArchiveLock,
    BLOB_PORT,
    IMAGE_ASSETS_PORT,
    WorkspaceLocalStore,
    TerminalServer,
    SsrMountHook,
  ],
})
export class InfraModule {}
