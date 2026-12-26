import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import Logger from '@/server/utils/logger';
import { fetchWithProxy } from '@/server/utils/fetch-with-proxy';
import { toWebp } from './image-convert';
import type { ImageAssetsPort, StoredImage } from './image-assets.port';
import { ASSET_PREFIX, BLOB_PORT, type BlobStorePort } from './blob-store.port';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 20_000;

/** 图片落地：下载（可走代理）→ WebP → 按内容哈希命名 → 存对象存储。 */
@Injectable()
export class ImageAssetsService implements ImageAssetsPort {
  private readonly logger = Logger.child({ source: 'ImageAssets' });

  constructor(@Inject(BLOB_PORT) private readonly blob: BlobStorePort) {}

  async storeImage(
    url: string,
    signal?: AbortSignal,
    timeoutMs = DOWNLOAD_TIMEOUT_MS,
  ): Promise<StoredImage | null> {
    try {
      const bytes = await this.download(url, signal, timeoutMs);
      if (!bytes) return null;
      const image = await toWebp(bytes.bytes, bytes.mime);
      const digest = createHash('sha1')
        .update(image.bytes)
        .digest('hex')
        .slice(0, 12);
      await this.blob.put(
        `${ASSET_PREFIX}/${digest}.${image.ext}`,
        image.bytes,
        image.mime,
      );
      return {
        path: `/kb/${ASSET_PREFIX}/${digest}.${image.ext}`,
        bytes: image.bytes.length,
      };
    } catch (error) {
      this.logger.warn(
        `image store failed ${url.slice(0, 120)}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  private async download(
    url: string,
    signal?: AbortSignal,
    timeoutMs = DOWNLOAD_TIMEOUT_MS,
  ): Promise<{ bytes: Buffer; mime: string } | null> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await fetchWithProxy(url, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      proxy: process.env['WEB_FETCH_PROXY'],
    });
    if (!res.ok) {
      this.logger.warn(`image fetch ${url.slice(0, 120)} → ${res.status}`);
      return null;
    }
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > MAX_IMAGE_BYTES) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return null;
    return { bytes, mime: res.headers.get('content-type') ?? '' };
  }
}
