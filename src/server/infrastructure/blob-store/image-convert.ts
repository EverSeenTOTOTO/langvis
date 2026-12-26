import { spawn } from 'node:child_process';

const CONVERTIBLE = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/bmp',
  'image/tiff',
  'image/avif',
]);
const FFMPEG_TIMEOUT_MS = 30_000;
const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/avif': 'avif',
};

export interface ImageBytes {
  bytes: Buffer;
  mime: string;
  ext: string;
}

/** 统一转 WebP（q=80）。转不了、ffmpeg 不在、或转完不更小——都保留原字节；SVG / GIF 原样保留。 */
export async function toWebp(bytes: Buffer, mime: string): Promise<ImageBytes> {
  const normalized = mime.split(';')[0]?.trim() ?? '';
  const original: ImageBytes = {
    bytes,
    mime: normalized || 'application/octet-stream',
    ext: EXT_BY_MIME[normalized] ?? 'bin',
  };
  if (!CONVERTIBLE.has(normalized)) return original;
  const converted = await runFfmpeg(bytes).catch(() => null);
  if (!converted?.length || converted.length >= bytes.length) return original;
  return { bytes: converted, mime: 'image/webp', ext: 'webp' };
}

/** ffmpeg 走 stdin→stdout，不落临时文件；缺 ffmpeg 或编码器时直接抛给调用方兜底。 */
const runFfmpeg = (input: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-f',
        'webp',
        '-c:v',
        'libwebp',
        '-quality',
        '80',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const chunks: Buffer[] = [];
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), FFMPEG_TIMEOUT_MS);
    child.stdout.on('data', chunk => chunks.push(chunk as Buffer));
    child.stderr.on('data', chunk => (stderr += String(chunk)));
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(0, 200)}`));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
