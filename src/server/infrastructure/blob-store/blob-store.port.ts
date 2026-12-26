/** 二进制对象存储契约（S3 兼容）。知识库图片用它；以后 upload/ 迁移也走这里。 */
export interface BlobStorePort {
  /** 存一个对象；key 形如 `assets/<sha12>.webp`。 */
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** 取一个对象；不存在返回 null。 */
  get(key: string): Promise<{ body: Buffer; contentType: string } | null>;
}

export const BLOB_PORT = Symbol('BLOB_PORT');

/** 图片资产的对象键前缀。写的人（ImageAssets）与读的人（/kb 挂载）都从这里取，键才对得上。 */
export const ASSET_PREFIX = 'assets';
