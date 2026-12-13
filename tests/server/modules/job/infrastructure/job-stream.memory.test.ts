import { describe, it, expect } from 'vitest';
import { MemoryJobStreamStore } from '@/server/modules/job/infrastructure/job-stream.memory';
import { compareSeq } from '@/server/modules/job/domain/port/job-stream.port';
import type { EnrichedEvent } from '@/shared/types/events';

const ev = (content: string): EnrichedEvent => ({
  type: 'text_chunk',
  content,
  runId: 'job_1',
  at: 0,
});

describe('MemoryJobStreamStore —— 与 Redis 实现对齐的流语义', () => {
  it('seq 单调;read 的 since 为开区间(不重发已处理条目)', async () => {
    const store = new MemoryJobStreamStore();
    const a = await store.append('job_1', [ev('a'), ev('b')]);
    const b = await store.append('job_1', [ev('c')]);

    expect(a[1]!.seq > a[0]!.seq).toBe(true);
    expect(b[0]!.seq > a[1]!.seq).toBe(true);
    expect((await store.read('job_1')).map(e => e.event)).toEqual([
      ev('a'),
      ev('b'),
      ev('c'),
    ]);
    // since=第一条 → 只回其后
    expect(
      (await store.read('job_1', { since: a[0]!.seq })).map(e => e.event),
    ).toEqual([ev('b'), ev('c')]);
    expect(await store.read('job_1', { since: b[0]!.seq })).toEqual([]);
    // 游标 '0'(从头回放)早于任何条目
    expect(
      (await store.read('job_1', { since: '0' })).map(e => e.event),
    ).toHaveLength(3);
  });

  it('compareSeq 按数值比:同毫秒序号不按字典序,0 早于一切条目', () => {
    expect(compareSeq('1734089600000-10', '1734089600000-9')).toBeGreaterThan(
      0,
    );
    expect(compareSeq('1734089600001-0', '1734089600000-999')).toBeGreaterThan(
      0,
    );
    expect(compareSeq('1734089600000-5', '1734089600000-5')).toBe(0);
    expect(compareSeq('0', '1734089600000-0')).toBeLessThan(0);
  });

  it('不同作业的流互不可见;流不存在 → read 空、firstSeq null', async () => {
    const store = new MemoryJobStreamStore();
    await store.append('job_1', [ev('x')]);
    expect(await store.read('job_2')).toEqual([]);
    expect(await store.firstSeq('job_1')).toBeTruthy();
    expect(await store.firstSeq('job_2')).toBeNull();
  });

  it('reader.read 阻塞唤醒与超时', async () => {
    const store = new MemoryJobStreamStore();
    const reader = await store.openReader();
    await store.append('job_1', [ev('x')]);
    const last = (await store.read('job_1')).at(-1)!.seq;

    // 超时路径
    const started = Date.now();
    expect(await reader.read('job_1', last, 80)).toEqual([]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(70);

    // 唤醒路径:读阻塞期间追加
    const pending = reader.read('job_1', last, 5000);
    setTimeout(() => void store.append('job_1', [ev('y')]), 20);
    const got = await pending;
    expect(got.map(e => e.event)).toEqual([ev('y')]);

    await reader.close();
  });

  it('expire 后流不可读(窗口期外自动失效)', async () => {
    const store = new MemoryJobStreamStore();
    await store.append('job_1', [ev('x')]);
    await store.expire('job_1', -1); // 已过期
    expect(await store.read('job_1')).toEqual([]);
    expect(await store.firstSeq('job_1')).toBeNull();
  });
});
