import type { JSONSchemaType } from 'ajv';
import type { ConfigFragment } from './config-fragment';

export interface ContextConfig {
  /** 压缩触发比例：视图 tokens 超过 contextSize×此值即压缩（每次调模型之前检查）。默认 0.8。 */
  threshold?: number;
  /** 单条工具结果进入上下文的上限（字符）：超出即全文落盘、上下文只留桩。默认 8000。 */
  toolOutputCap?: number;
  /** 压缩模型；缺省用本会话模型。 */
  modelId?: string;
}

// 对象层 default 让压缩与写入限流默认开；属性级 default 兜存量配置里的残缺对象。
// 不设 additionalProperties:false——存量会话配置里可能还带着旧节的键。
export const CONTEXT_FRAGMENT: ConfigFragment<'context', ContextConfig> = {
  key: 'context',
  schema: {
    type: 'object',
    nullable: true,
    default: { threshold: 0.8, toolOutputCap: 8000 },
    title: 'Context Management',
    description:
      '上下文管理：常规累计，视图超过 contextSize×threshold 时一次性全盘压缩（被覆盖的原文归档可回查）；单条工具结果超上限即落盘留桩。设为 null 全部关闭。',
    properties: {
      threshold: {
        type: 'number',
        default: 0.8,
        minimum: 0.1,
        maximum: 0.99,
        nullable: true,
        description: '压缩触发比例（contextSize×），默认 0.8',
      },
      toolOutputCap: {
        type: 'integer',
        default: 8000,
        minimum: 200,
        nullable: true,
        description:
          '单条工具结果进入上下文的上限（字符）：超出即全文落盘、上下文只留桩。默认 8000',
      },
      modelId: {
        type: 'string',
        nullable: true,
        description: '压缩模型；缺省用本会话模型',
      },
    },
  } as unknown as JSONSchemaType<unknown>,
};
