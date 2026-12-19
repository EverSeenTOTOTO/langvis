import { describe, it, expect } from 'vitest';
import { parse } from '@/server/utils/schemaValidator';
import {
  configSchema,
  type ConversationConfig,
} from '@/server/modules/conversation/contracts';

// 上下文管理的配置默认值:对象层 default 让压缩与写入限流默认开;属性不给默认值——留空就按模型窗口推导。
// 显式 null = 全部关闭。

describe('context 配置:留空即按模型窗口推导', () => {
  it('配置里没提 context → 空对象(压缩与限流都开),阈值与上限都不写死', () => {
    const config = parse(configSchema, {}) as ConversationConfig;
    expect(config.context).toEqual({});
  });

  it('显式给了的值原样保留:阈值比例、字符上限;显式 null 保持 null(关闭)', () => {
    const explicit = parse(configSchema, {
      context: { threshold: 0.9, toolOutputCap: 20000 },
    }) as ConversationConfig;
    expect(explicit.context).toEqual({
      threshold: 0.9,
      toolOutputCap: 20000,
    });

    const off = parse(configSchema, { context: null }) as ConversationConfig;
    expect(off.context).toBeNull();
  });
});
