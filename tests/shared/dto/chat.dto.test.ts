import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import { StartChatRequestDto } from '@/shared/dto/controller/chat.dto';

// 弱网重发的幂等键:可选、必须是字符串;缺失时不出现在校验结果里(不落 undefined 键)。
describe('StartChatRequestDto —— clientRequestId', () => {
  const base = { conversationId: 'conv_1', role: 'user', content: 'hi' };

  it('带幂等键:原样透传', async () => {
    await expect(
      StartChatRequestDto.validate({ ...base, clientRequestId: 'req-abc' }),
    ).resolves.toEqual({ ...base, clientRequestId: 'req-abc' });
  });

  it('缺省:结果里没有该键', async () => {
    const out = await StartChatRequestDto.validate(base);
    expect(out).toEqual(base);
    expect('clientRequestId' in out).toBe(false);
  });

  it('数字按项目 ajv 配置强制转为字符串;无法转换的值被拒', async () => {
    await expect(
      StartChatRequestDto.validate({ ...base, clientRequestId: 123 }),
    ).resolves.toMatchObject({ clientRequestId: '123' });
    await expect(
      StartChatRequestDto.validate({ ...base, clientRequestId: { id: 1 } }),
    ).rejects.toThrow();
  });
});
