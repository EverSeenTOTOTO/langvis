import { describe, it, expect } from 'vitest';
import { parse } from '@/server/utils/schemaValidator';
import {
  configSchema,
  type ConversationConfig,
} from '@/server/modules/conversation/contracts';

// 写入时限流的配置默认值:新会话与只带旧键的存量配置都要拿到上限;显式 null = 关闭。

describe('context.toolOutputCap 的默认值', () => {
  it('配置里没提 context → 默认 8000', () => {
    const config = parse(configSchema, {}) as ConversationConfig;
    expect(config.context?.toolOutputCap).toBe(8000);
  });

  it('存量配置只带旧键 → 补默认值;显式 null 保持 null(关闭)', () => {
    const legacy = parse(configSchema, {
      context: { runFold: { threshold: 0.95 } },
    }) as ConversationConfig;
    expect(legacy.context?.toolOutputCap).toBe(8000);

    const off = parse(configSchema, { context: null }) as ConversationConfig;
    expect(off.context).toBeNull();
  });
});
