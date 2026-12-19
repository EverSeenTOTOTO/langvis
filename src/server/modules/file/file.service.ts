/// <reference types="multer" />
import { createReadStream, promises as fs } from 'fs';
import path from 'path';
import { resolveSafePath } from '@/server/utils/pathSafety';
import { DEFAULT_UPLOAD_CONFIG } from '@/shared/constants';
import { generateId } from '@/shared/utils';

/** saveFile 校验失败时抛出；FileController 据此映射 400。 */
export class FileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileValidationError';
  }
}

export class FileService {
  private readonly uploadDir: string;

  constructor() {
    this.uploadDir = path.join(process.cwd(), 'upload');
  }

  private validatePath(filename: string): string {
    return resolveSafePath(filename, this.uploadDir);
  }

  async downloadFile(filename: string): Promise<Buffer | null> {
    try {
      const filePath = this.validatePath(filename);
      await fs.access(filePath);
      const fileBuffer = await fs.readFile(filePath);
      return fileBuffer;
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return null;
      }
      throw error;
    }
  }

  async createReadStream(
    filename: string,
    options?: { start?: number; end?: number },
  ): Promise<NodeJS.ReadableStream> {
    const filePath = this.validatePath(filename);

    try {
      await fs.access(filePath);
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        throw new Error('File not found');
      }
      throw error;
    }

    const stream = createReadStream(filePath, options);
    return stream;
  }

  async getFileStats(
    filename: string,
  ): Promise<{ size: number; mtime: Date } | null> {
    try {
      const filePath = this.validatePath(filename);
      const stats = await fs.stat(filePath);
      // 目录不是可读取的文件：与不存在同样回 null（调用方映射 404），否则流会在响应头发出后才报 EISDIR。
      if (!stats.isFile()) return null;
      return {
        size: stats.size,
        mtime: stats.mtime,
      };
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return null;
      }
      throw error;
    }
  }

  getFilePath(filename: string): string {
    return this.validatePath(filename);
  }

  /** 上传限额取自 shared 的 DEFAULT_UPLOAD_CONFIG（与 upload ConfigFragment、客户端 picker 同源）。 */
  private validateUpload(file: Express.Multer.File): void {
    if (
      DEFAULT_UPLOAD_CONFIG.maxSize &&
      file.size > DEFAULT_UPLOAD_CONFIG.maxSize
    ) {
      throw new FileValidationError(
        `File size ${file.size} exceeds limit: ${DEFAULT_UPLOAD_CONFIG.maxSize} bytes`,
      );
    }
    if (!DEFAULT_UPLOAD_CONFIG.allowedTypes.includes('*')) {
      const allowed = DEFAULT_UPLOAD_CONFIG.allowedTypes.some(
        (type: string) => {
          if (type.endsWith('/*')) {
            return file.mimetype.startsWith(type.slice(0, -1));
          }
          return file.mimetype === type;
        },
      );
      if (!allowed) {
        throw new FileValidationError(
          `File type ${file.mimetype} not allowed. Allowed types: ${DEFAULT_UPLOAD_CONFIG.allowedTypes.join(', ')}`,
        );
      }
    }
  }

  async saveFile(
    file: Express.Multer.File,
    dir?: string,
  ): Promise<{
    filename: string;
    url: string;
    size: number;
    mimeType: string;
  }> {
    this.validateUpload(file);
    const ext = path.extname(file.originalname) || '';
    const baseName = `${generateId('file')}${ext}`;
    const filename = dir ? `${dir}/${baseName}` : baseName;

    const filePath = this.getFilePath(filename);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, file.buffer);

    const publicUrl = process.env.PUBLIC_URL || '';
    const url = publicUrl
      ? `${publicUrl}/api/files/play/${filename}`
      : `/api/files/play/${filename}`;

    return {
      filename,
      url,
      size: file.size,
      mimeType: file.mimetype,
    };
  }
}
