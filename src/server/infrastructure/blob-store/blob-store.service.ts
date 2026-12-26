import { Injectable, type OnModuleInit } from '@nestjs/common';
import { AwsClient } from 'aws4fetch';
import Logger from '@/server/utils/logger';
import type { BlobStorePort } from './blob-store.port';

const CONNECT_TIMEOUT_MS = 15_000;
const IO_TIMEOUT_MS = 60_000;

// S3 兼容对象存储客户端（aws4fetch 只做 sigv4 签名，请求自己发）；端点、桶、凭据全走环境变量，本地经隧道。
// 路径风格（endpoint/bucket/key）：RustFS 与 MinIO 自建实例都支持，不依赖虚拟主机寻址。
@Injectable()
export class BlobStoreService implements BlobStorePort, OnModuleInit {
  private readonly logger = Logger.child({ source: 'BlobStore' });
  private readonly endpoint = (
    process.env['LANGVIS_OSS_ENDPOINT'] ?? ''
  ).replace(/\/$/, '');
  private readonly bucket = process.env['LANGVIS_OSS_BUCKET'] ?? '';
  private readonly client = new AwsClient({
    accessKeyId: process.env['LANGVIS_OSS_ACCESS_KEY'] ?? '',
    secretAccessKey: process.env['LANGVIS_OSS_SECRET_KEY'] ?? '',
    region: process.env['LANGVIS_OSS_REGION'] ?? 'us-east-1',
    service: 's3',
  });

  get configured(): boolean {
    return Boolean(
      this.endpoint &&
        this.bucket &&
        process.env['LANGVIS_OSS_ACCESS_KEY'] &&
        process.env['LANGVIS_OSS_SECRET_KEY'],
    );
  }

  /** 桶不存在就建（幂等：已存在时 S3 回 409 BucketAlreadyOwnedByYou，当成功）。 */
  async onModuleInit(): Promise<void> {
    if (!this.configured) {
      this.logger.warn(
        'LANGVIS_OSS_* not set — image archiving will keep remote URLs',
      );
      return;
    }
    const res = await this.send(
      `/${this.bucket}`,
      { method: 'PUT' },
      CONNECT_TIMEOUT_MS,
    );
    if (res.ok || res.status === 409) {
      this.logger.info(`Blob store ready: ${this.endpoint}/${this.bucket}`);
      return;
    }
    this.logger.warn(
      `ensure bucket failed: ${res.status} ${(await res.text()).slice(0, 200)}`,
    );
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    const res = await this.send(`/${this.bucket}/${key}`, {
      method: 'PUT',
      // fetch 的 BodyInit 不收 Node Buffer：拷成普通 ArrayBuffer 支撑的 Uint8Array（图片 ≤5MB）
      body: new Uint8Array(body),
      headers: { 'content-type': contentType },
    });
    if (!res.ok) {
      throw new Error(
        `blob put ${key} failed: ${res.status} ${(await res.text()).slice(0, 200)}`,
      );
    }
  }

  async get(
    key: string,
  ): Promise<{ body: Buffer; contentType: string } | null> {
    const res = await this.send(`/${this.bucket}/${key}`, { method: 'GET' });
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) {
      throw new Error(`blob get ${key} failed: ${res.status}`);
    }
    return {
      body: Buffer.from(await res.arrayBuffer()),
      contentType:
        res.headers.get('content-type') ?? 'application/octet-stream',
    };
  }

  private async send(
    path: string,
    init: RequestInit,
    timeoutMs = IO_TIMEOUT_MS,
  ): Promise<Response> {
    if (!this.configured)
      throw new Error('blob store not configured (LANGVIS_OSS_*)');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.client.fetch(`${this.endpoint}${path}`, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
