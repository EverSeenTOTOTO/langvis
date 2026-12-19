import type { JSONSchemaType } from 'ajv';
import type { ConfigFragment } from './config-fragment';

export interface ContextConfig {
  /** 压缩触发比例：视图 tokens 超过 contextSize×此值即压缩。留空按模型窗口推导（八成，且给一步产出留 2k 余量）。 */
  threshold?: number;
  /** 单条工具结果进入上下文的上限（字符）：超出即全文落盘、上下文只留桩。留空按模型窗口推导（约 4%，夹在 600–12k token）。 */
  toolOutputCap?: number;
  /** 压缩模型；缺省用本会话模型。 */
  modelId?: string;
}

// 对象层 default 让压缩与写入限流默认开；属性不给默认值——留空就按模型窗口推导（contextBudget）。
// 不设 additionalProperties:false——存量会话配置里可能还带着旧节的键。
export const CONTEXT_FRAGMENT: ConfigFragment<'context', ContextConfig> = {
  key: 'context',
  schema: {
    type: 'object',
    nullable: true,
    default: {},
    title: 'Context Management',
    description:
      '上下文管理：常规累计，视图越过阈值（按模型窗口推导）时一次性全盘压缩（被覆盖的原文归档可回查）；单条工具结果超上限即落盘留桩。各项留空即按模型窗口推导，设为 null 全部关闭。',
    properties: {
      threshold: {
        type: 'number',
        minimum: 0.1,
        maximum: 0.99,
        nullable: true,
        description: '压缩触发比例（contextSize×）；留空按模型窗口推导',
      },
      toolOutputCap: {
        type: 'integer',
        minimum: 200,
        nullable: true,
        description:
          '单条工具结果进入上下文的上限（字符）：超出即全文落盘、上下文只留桩；留空按模型窗口推导',
      },
      modelId: {
        type: 'string',
        nullable: true,
        description: '压缩模型；缺省用本会话模型',
      },
    },
  } as unknown as JSONSchemaType<unknown>,
};
