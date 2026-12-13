import { DtoValidationPipe } from '@/server/pipes/dto-validation.pipe';
import { ModelsQueryRequestDto } from '@/shared/dto/controller';
import { Controller, Get, Inject, Query } from '@nestjs/common';
import type { ModelType } from '@/shared/types/provider';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry/model-registry.port';
import { MODEL_REGISTRY_PORT } from '@/server/infrastructure/model-registry/model-registry.port';

// 模型目录（providers.json 聚合）——设置页模型选择数据源。
@Controller('models')
export class ModelsController {
  constructor(
    @Inject(MODEL_REGISTRY_PORT) private modelRegistry: ModelRegistryPort,
  ) {}

  @Get()
  getModels(
    @Query(new DtoValidationPipe(ModelsQueryRequestDto)) q?: { type?: string },
  ) {
    const modelType = (q?.type ?? 'chat') as ModelType;
    return this.modelRegistry.getGroupedModelsByType(modelType);
  }
}
