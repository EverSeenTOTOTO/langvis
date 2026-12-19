import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ModelRegistryService } from '@/server/infrastructure/model-registry/model-registry.service';
import logger from '@/server/utils/logger';

// 注册表在构造时读 providers 配置:没声明窗口的聊天模型要有一条启动警告,别等到压缩/状态条出问题才发现。
describe('ModelRegistryService —— 无窗口模型的启动警告', () => {
  let configFile: string;
  const previousEnv = process.env.LANGVIS_PROVIDERS_CONFIG;

  beforeEach(async () => {
    configFile = path.join(tmpdir(), `langvis-providers-${process.pid}.json`);
    await fs.writeFile(
      configFile,
      JSON.stringify([
        {
          id: 'fake',
          name: 'fake',
          baseUrl: 'http://127.0.0.1:1/v1',
          apiKey: 'test',
          models: [
            { id: 'sized', name: 'Sized', type: 'chat', contextSize: 32_000 },
            { id: 'small', name: 'Small', type: 'chat' },
            { id: 'embed', name: 'Embed', type: 'embedding' },
          ],
        },
      ]),
    );
    process.env.LANGVIS_PROVIDERS_CONFIG = configFile;
  });

  afterEach(async () => {
    if (previousEnv === undefined) delete process.env.LANGVIS_PROVIDERS_CONFIG;
    else process.env.LANGVIS_PROVIDERS_CONFIG = previousEnv;
    await fs.rm(configFile, { force: true });
    vi.restoreAllMocks();
  });

  it('没声明窗口的聊天模型各有一条警告(带模型名与后果);有声明的与嵌入模型不警告', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    new ModelRegistryService();
    const messages = warn.mock.calls.map(args => String(args[0]));
    expect(
      messages.filter(
        m => m.includes('fake:small') && m.includes('compaction'),
      ),
    ).toHaveLength(1);
    expect(messages.some(m => m.includes('fake:sized'))).toBe(false);
    expect(messages.some(m => m.includes('fake:embed'))).toBe(false);
  });
});
