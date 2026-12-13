import type {
  GroupedModels,
  ModelDefinition,
  ModelType,
} from '@/shared/types/provider';

// 模型注册表契约:消费方(agent/conversation/email application 与 models 路由)
// 只依赖此接口,具体实现(读 providers.json 的 IO adapter)经 MODEL_REGISTRY_PORT 注入。
export interface ModelRegistryPort {
  resolveContextSize(runtimeConfig: { model?: { modelId?: string } }): number;
  getDefaultModel(type: ModelType): ModelDefinition | undefined;
  getGroupedModelsByType(type: ModelType): GroupedModels[];
}

export const MODEL_REGISTRY_PORT = Symbol('MODEL_REGISTRY_PORT');
