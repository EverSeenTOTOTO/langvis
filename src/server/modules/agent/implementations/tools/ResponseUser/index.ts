import { tool } from '@/server/modules/agent/application/tools/register-tool';
import type { Logger } from '@/server/utils/logger';
import { ToolIds } from '@/shared/constants';
import type { ToolConfig } from '@/shared/types';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';
import type { RunEvent } from '@/shared/types/events';
import { Tool } from '@/server/modules/agent/domain/model/tool.base';
import type { TextToSpeechInput } from '../TextToSpeech';
import type { ResponseUserVoice } from './config';

export interface ResponseUserInput {
  message: string;
  voice?: ResponseUserVoice;
}

export interface ResponseUserOutput {
  delivered: boolean;
}

// ResponseUser — 人机边界交付工具：message 已由 react-loop 流式以 text_chunk 流出，此处不重复 yield。
// 可选的语音回复在交付后合成，失败仅告警。
@tool(ToolIds.RESPONSE_USER)
export default class ResponseUserTool extends Tool<ResponseUserOutput> {
  readonly id!: string;
  readonly config!: ToolConfig;
  protected readonly logger!: Logger;

  async *call(
    ctx: ToolCallContext,
  ): AsyncGenerator<RunEvent, ResponseUserOutput, void> {
    ctx.signal.throwIfAborted();

    const { message, voice } = ctx.input as unknown as ResponseUserInput;

    if (voice) {
      yield* this.synthesizeAudio(ctx, message, voice);
    }

    this.logger.info(`ResponseUser delivered for run ${ctx.run.runId}`);

    return { delivered: true };
  }

  // 合成语音并流出 audio 事件。voice 缺失或合成失败时仅告警、返回—— 文本回复已交付，音频是附加产物，其失败不应让本轮报错。
  private async *synthesizeAudio(
    ctx: ToolCallContext,
    message: string,
    voice: ResponseUserVoice,
  ): AsyncGenerator<RunEvent, void, void> {
    this.logger.info(
      `Generating speech audio response for run ${ctx.run.runId}`,
    );

    try {
      const params: TextToSpeechInput = {
        text: message,
        reqId: ctx.run.runId,
        voice: voice.voice,
        emotion: voice.emotion,
      };
      const result = await ctx.llm.tts(undefined, params, ctx.signal);
      yield { type: 'audio', filePath: result.filePath, voice: result.voice };
    } catch (err) {
      this.logger.warn(
        `ResponseUser TTS failed for run ${ctx.run.runId}: ${(err as Error)?.message ?? err}`,
      );
    }
  }
}
