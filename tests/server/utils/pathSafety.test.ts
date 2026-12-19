import { describe, expect, it } from 'vitest';
import path from 'path';
import { resolveSafePath, validateFilename } from '@/server/utils/pathSafety';

const base = path.resolve('/srv/langvis/upload');

describe('resolveSafePath', () => {
  it('基目录下的相对路径解析到基目录内', () => {
    expect(resolveSafePath('tts/req_a1b2c3d4.mp3', base)).toBe(
      path.join(base, 'tts', 'req_a1b2c3d4.mp3'),
    );
  });

  it.each([
    '../.env',
    '..\\.env',
    '/etc/passwd',
    'a/../../x',
    '.',
    'file\tname',
  ])('拒绝 %j', filename => {
    expect(() => resolveSafePath(filename, base)).toThrow();
  });

  it('同父目录下的兄弟目录不算在基目录内（前缀比较带分隔符）', () => {
    expect(() => resolveSafePath('../upload-evil/x', base)).toThrow(
      /Invalid filename/,
    );
  });

  it('URL 编码的穿越在解码后同样被拒', () => {
    expect(validateFilename('%2e%2e%2fsecret')).toBe(false);
    expect(validateFilename('%2e%2e/secret')).toBe(false);
  });
});
