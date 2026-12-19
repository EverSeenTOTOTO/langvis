import { api, ApiRequest } from '@/client/decorator/api';
import { store } from '@/client/decorator/store';
import type {
  SpeechToTextResponse,
  UploadFileResponse,
} from '@/shared/dto/controller';

/** 文件区的接口声明：上传与语音转写。当前没有组件调用，留着给后续的附件 / 语音入口。 */
@store()
export class FileStore {
  @api('/api/files/upload', { method: 'post' })
  async upload(
    _params: { file: File; agent?: string; dir?: string },
    req?: ApiRequest<{ file: File; agent?: string; dir?: string }>,
  ): Promise<UploadFileResponse> {
    return req!.send() as Promise<UploadFileResponse>;
  }

  @api('/api/stt/transcribe', { method: 'post' })
  async stt(
    _params: {
      filePath: string;
      mimeType: string;
      language?: string;
      temperature?: number;
      diarize?: boolean;
    },
    req?: ApiRequest<{
      filePath: string;
      mimeType: string;
      language?: string;
      temperature?: number;
      diarize?: boolean;
    }>,
  ): Promise<SpeechToTextResponse> {
    return req!.send() as Promise<SpeechToTextResponse>;
  }
}
