import { describe, it, expect } from 'vitest';
import {
  contextBudget,
  compactionBudgetTokens,
  roughTokens,
  LEDGER_CAPS,
} from '@/server/shared/context/budget';

// 上下文预算的唯一入口：全部从模型窗口推导。三档窗口各核一遍数值，配置里的显式值优先。
describe('contextBudget —— 从模型窗口推导', () => {
  it('8k 小模型：阈值给一步产出留 2k 余量，其余上限落到夹值下限附近', () => {
    const b = contextBudget(8192);
    expect(b.thresholdTokens).toBe(6192); // min(8192×0.8, 8192−2000)
    expect(b.keepTokens).toBe(2048);
    expect(b.keptTokens).toBe(819);
    expect(b.toolOutputTokens).toBe(600);
    expect(b.toolOutputCapChars).toBeUndefined();
    expect(b.stubPreviewChars).toBe(450);
    expect([b.askTokens, b.asksTotalTokens]).toEqual([200, 500]);
    expect(b.snapshotTokens).toBe(328);
    expect(b.ledger).toEqual({
      filePaths: 20,
      failedCommands: 7,
      otherTools: 6,
    });
    expect([b.cooldownRows, b.cooldownTokens]).toEqual([8, 410]);
  });

  it('32k：全按比例走', () => {
    const b = contextBudget(32_768);
    expect(b.thresholdTokens).toBe(26_214);
    expect(b.keepTokens).toBe(8192);
    expect(b.keptTokens).toBe(3277);
    expect(b.toolOutputTokens).toBe(1311);
    expect(b.stubPreviewChars).toBe(983);
    expect([b.askTokens, b.asksTotalTokens]).toEqual([328, 1638]);
    expect(b.snapshotTokens).toBe(1311);
    expect(b.ledger).toEqual({
      filePaths: 20,
      failedCommands: 7,
      otherTools: 6,
    });
  });

  it('1M：阈值就是八成，其余上限顶到夹值上限', () => {
    const b = contextBudget(1_000_000);
    expect(b.thresholdTokens).toBe(800_000);
    expect(b.keepTokens).toBe(250_000);
    expect(b.keptTokens).toBe(12_000);
    expect(b.toolOutputTokens).toBe(12_000);
    expect(b.stubPreviewChars).toBe(6000);
    expect([b.askTokens, b.asksTotalTokens]).toEqual([2000, 8000]);
    expect(b.snapshotTokens).toBe(2000);
    expect(b.ledger).toEqual(LEDGER_CAPS);
    expect(b.cooldownTokens).toBe(50_000);
  });

  it('极小窗口：阈值不低于一半', () => {
    expect(contextBudget(3000).thresholdTokens).toBe(1500);
  });

  it('配置里显式给了的量优先：阈值比例直接乘，工具产出按字符', () => {
    const b = contextBudget(8192, { threshold: 0.9, toolOutputCap: 8000 });
    expect(b.thresholdTokens).toBe(7373);
    expect(b.toolOutputCapChars).toBe(8000);
    expect(b.toolOutputTokens).toBe(600);
  });

  it('context 配成 null：压缩与写入限流全关', () => {
    const b = contextBudget(8192, null);
    expect(b.thresholdTokens).toBeUndefined();
    expect(b.toolOutputTokens).toBeUndefined();
    expect(b.toolOutputCapChars).toBeUndefined();
  });

  it('窗口未知：压缩关闭，其余按名义窗口推导', () => {
    const b = contextBudget(undefined);
    expect(b.windowTokens).toBeUndefined();
    expect(b.thresholdTokens).toBeUndefined();
    expect(b.toolOutputTokens).toBe(1280);
    expect(b.keepTokens).toBe(8000);
  });

  it('窗口为 0(注册表对缺 contextSize 的模型给的值)同样算未知：不能算出阈值 0 去 tick tick 压缩', () => {
    const b = contextBudget(0);
    expect(b.windowTokens).toBeUndefined();
    expect(b.thresholdTokens).toBeUndefined();
    expect(b.toolOutputTokens).toBe(1280);
  });
});

describe('compactionBudgetTokens', () => {
  it('压缩模型窗口的四分之三；未知时按会话模型的窗口，再未知按名义窗口', () => {
    expect(compactionBudgetTokens(contextBudget(8192), 32_000)).toBe(24_000);
    expect(compactionBudgetTokens(contextBudget(8192), undefined)).toBe(6144);
    expect(compactionBudgetTokens(contextBudget(undefined), undefined)).toBe(
      24_000,
    );
  });
});

describe('roughTokens —— 写入限流用的粗估', () => {
  it('中日韩字符约一个一个 token，其余约四个一个 token', () => {
    expect(roughTokens('中'.repeat(1000))).toBe(1100);
    expect(roughTokens('a'.repeat(1000))).toBe(250);
    expect(roughTokens('')).toBe(0);
  });
});
