export type ModelType = 'chat' | 'embedding' | 'tts' | 'stt';

export interface ModelDefaults {
  temperature?: number;
  topP?: number;
  voice?: string;
  emotion?: string;
  speedRatio?: number;
  extraBody?: Record<string, unknown>;
}

export interface ModelDefinition {
  id: string;
  name: string;
  type: ModelType;
  contextSize?: number;
  multimodal?: boolean;
  endpoint?: string;
  primary?: boolean;
  /** 流式调用是否带 stream_options.include_usage 取服务商用量；缺省开，服务商不认时在注册表关掉。 */
  streamUsage?: boolean;
  defaults?: ModelDefaults;
}

export interface ProviderDefinition {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  models: ModelDefinition[];
}

export interface GroupedModels {
  providerId: string;
  providerName: string;
  models: {
    id: string;
    name: string;
    multimodal?: boolean;
    contextSize?: number;
  }[];
}
