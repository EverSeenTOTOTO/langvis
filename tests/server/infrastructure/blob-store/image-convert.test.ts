import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toWebp } from '@/server/infrastructure/blob-store/image-convert';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

let dir = '';
let testCard = Buffer.alloc(0);

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webp-'));
  if (hasFfmpeg) {
    execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=320x240',
      '-frames:v',
      '1',
      path.join(dir, 'a.png'),
    ]);
    testCard = await fs.readFile(path.join(dir, 'a.png'));
  }
});
afterAll(async () => fs.rm(dir, { recursive: true, force: true }));

describe('toWebp —— 统一格式，但不比原来大', () => {
  it.runIf(hasFfmpeg)('png → webp，体积更小，mime/ext 随之改', async () => {
    const out = await toWebp(testCard, 'image/png; charset=binary');
    expect(out.mime).toBe('image/webp');
    expect(out.ext).toBe('webp');
    expect(out.bytes.length).toBeLessThan(testCard.length);
    expect(out.bytes.subarray(0, 4).toString()).toBe('RIFF');
  });

  it('svg / gif 原样保留', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(await toWebp(svg, 'image/svg+xml')).toEqual({
      bytes: svg,
      mime: 'image/svg+xml',
      ext: 'svg',
    });
    expect((await toWebp(Buffer.from('GIF89a'), 'image/gif')).ext).toBe('gif');
  });

  it('没有 mime 也保留原字节，ext 兜底为 bin', async () => {
    const raw = Buffer.from('not-an-image');
    expect(await toWebp(raw, '')).toEqual({
      bytes: raw,
      mime: 'application/octet-stream',
      ext: 'bin',
    });
  });

  it.runIf(hasFfmpeg)('ffmpeg 转不了的字节（不是图）→ 保留原字节', async () => {
    const junk = Buffer.from('definitely not an image');
    expect(await toWebp(junk, 'image/png')).toEqual({
      bytes: junk,
      mime: 'image/png',
      ext: 'png',
    });
  });
});
