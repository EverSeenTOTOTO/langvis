import { BaseDto, dto } from '../base';

export interface UploadFileFormRequest {
  dir?: string;
  agent?: string;
}

@dto<UploadFileFormRequest>({
  type: 'object',
  properties: {
    dir: { type: 'string', nullable: true },
    agent: { type: 'string', nullable: true },
  },
})
export class UploadFileFormRequestDto
  extends BaseDto
  implements UploadFileFormRequest
{
  dir?: string;
  agent?: string;
}

export interface UploadFileResponse {
  filename: string;
  url: string;
  size: number;
  mimeType: string;
}

export interface UploadConfig {
  /** Maximum file size in bytes */
  maxSize?: number;
  /** Allowed MIME types, e.g. ['image/*', 'application/pdf'] */
  allowedTypes?: string[];
  /** Maximum number of files per upload */
  maxCount?: number;
}
