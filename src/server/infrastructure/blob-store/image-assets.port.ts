/** 图片资产：给一个远端图片 URL，下载、转 WebP、存进对象存储，返回站内路径；任何失败返回 null（调用方保留原链接）。 */
export interface StoredImage {
  /** 站内路径：/kb/assets/<sha12>.<ext> */
  path: string;
  /** 落地的字节数（整篇上限按它累计）。 */
  bytes: number;
}

export interface ImageAssetsPort {
  /** timeoutMs 缺省 20 秒；批量回填自己放宽——慢源站的图几十秒才下得完，超时就永久留在远端。 */
  storeImage(
    url: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<StoredImage | null>;
}

export const IMAGE_ASSETS_PORT = Symbol('IMAGE_ASSETS_PORT');
