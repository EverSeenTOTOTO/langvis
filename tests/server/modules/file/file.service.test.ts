import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import {
  FileService,
  FileValidationError,
} from '@/server/modules/file/file.service';

describe('FileService', () => {
  let fileService: FileService;
  const testFileName = 'test-file.txt';
  const testContent = 'Test file content';
  const uploadDir = path.join(process.cwd(), 'upload');

  beforeAll(async () => {
    fileService = new FileService();

    // Ensure upload directory exists
    await fs.mkdir(uploadDir, { recursive: true });

    // Create test file
    await fs.writeFile(path.join(uploadDir, testFileName), testContent);
  });

  afterAll(async () => {
    // Clean up test files
    try {
      await fs.unlink(path.join(uploadDir, testFileName));
    } catch {
      // File might not exist, ignore error
    }
  });

  it('should download existing file', async () => {
    const buffer = await fileService.downloadFile(testFileName);
    expect(buffer).not.toBeNull();
    expect(buffer?.toString()).toBe(testContent);
  });

  it('should return null for non-existing file', async () => {
    const buffer = await fileService.downloadFile('non-existing.txt');
    expect(buffer).toBeNull();
  });

  it('should get file stats for existing file', async () => {
    const stats = await fileService.getFileStats(testFileName);
    expect(stats).not.toBeNull();
    expect(stats?.size).toBeGreaterThan(0);
    expect(stats?.mtime).toBeInstanceOf(Date);
  });

  it('should return null stats for non-existing file', async () => {
    const stats = await fileService.getFileStats('non-existing.txt');
    expect(stats).toBeNull();
  });

  it('should return null stats for a directory', async () => {
    await fs.mkdir(path.join(uploadDir, 'stats-dir-test'), { recursive: true });
    const stats = await fileService.getFileStats('stats-dir-test');
    expect(stats).toBeNull();
    await fs.rm(path.join(uploadDir, 'stats-dir-test'), { recursive: true });
  });

  it('should get correct file path', () => {
    const filePath = fileService.getFilePath(testFileName);
    expect(filePath).toBe(path.join(uploadDir, testFileName));
  });
});

describe('FileService - Extended', () => {
  let fileService: FileService;
  const uploadDir = path.join(process.cwd(), 'upload');
  const testFiles: string[] = [];

  beforeAll(async () => {
    fileService = new FileService();
    await fs.mkdir(uploadDir, { recursive: true });
  });

  afterAll(async () => {
    // Clean up all test files
    for (const filename of testFiles) {
      try {
        await fs.unlink(path.join(uploadDir, filename));
      } catch {
        // Ignore
      }
    }
  });

  describe('saveFile', () => {
    it('should save file and return metadata', async () => {
      const mockFile = {
        originalname: 'test-upload.txt',
        buffer: Buffer.from('test content'),
        size: 12,
        mimetype: 'text/plain',
      } as Express.Multer.File;

      const result = await fileService.saveFile(mockFile);
      testFiles.push(result.filename);

      expect(result.filename).toMatch(/^file_[0-9a-f]{8}\.txt$/);
      expect(result.size).toBe(12);
      expect(result.mimeType).toBe('text/plain');
      expect(result.url).toContain('/api/files/play/');

      // Verify file exists
      const stats = await fs.stat(path.join(uploadDir, result.filename));
      expect(stats.size).toBe(12);
    });

    it('should generate unique filenames', async () => {
      const mockFile1 = {
        originalname: 'duplicate.txt',
        buffer: Buffer.from('content 1'),
        size: 9,
        mimetype: 'text/plain',
      } as Express.Multer.File;

      const mockFile2 = {
        originalname: 'duplicate.txt',
        buffer: Buffer.from('content 2'),
        size: 9,
        mimetype: 'text/plain',
      } as Express.Multer.File;

      const result1 = await fileService.saveFile(mockFile1);
      const result2 = await fileService.saveFile(mockFile2);
      testFiles.push(result1.filename, result2.filename);

      expect(result1.filename).not.toBe(result2.filename);
    });

    it('超 maxSize 抛 FileValidationError（不落盘）', async () => {
      const mockFile = {
        originalname: 'large.txt',
        buffer: Buffer.alloc(0),
        size: 10485761, // > 全局限额 10MB
        mimetype: 'text/plain',
      } as Express.Multer.File;

      const err = await fileService.saveFile(mockFile).catch(e => e);
      expect(err).toBeInstanceOf(FileValidationError);
      expect((err as Error).message).toContain('exceeds limit');
    });

    it('非许可类型抛 FileValidationError（不落盘）', async () => {
      const mockFile = {
        originalname: 'video.mp4',
        buffer: Buffer.from('test'),
        size: 4,
        mimetype: 'video/mp4',
      } as Express.Multer.File;

      const err = await fileService.saveFile(mockFile).catch(e => e);
      expect(err).toBeInstanceOf(FileValidationError);
      expect((err as Error).message).toContain('not allowed');
    });
  });
});
