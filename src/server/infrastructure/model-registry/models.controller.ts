import { DtoValidationPipe } from '@/server/pipes/dto-validation.pipe';
import { ModelsQueryRequestDto } from '@/shared/dto/controller';
import { Controller, Get, Inject, Query } from '@nestjs/common';
import type { ModelType } from '@/shared/types/provider';
import {
  MODEL_REGISTRY_PORT,
  type ModelRegistryPort,
} from './model-registry.port';

// 模型目录（providers.json 聚合）：终端列模型的数据源。读的是注册表本身，所以与注册表同处基础设施。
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
