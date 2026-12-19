import { ToolConfig } from '@/shared/types';
import {
  TTS_VOICES,
  TTS_EMOTIONS,
  type TtsVoice,
  type TtsEmotion,
} from '@/shared/constants';

/** 语音回复：给出即合成（没有开关）。可选的 voice / emotion 取值见参考消息里语音组的说明。 */
export interface ResponseUserVoice {
  voice: TtsVoice;
  emotion?: TtsEmotion;
}

export const config: ToolConfig<
  {
    message: string;
    voice?: ResponseUserVoice;
  },
  {
    delivered: boolean;
  }
> = {
  name: 'ResponseUser Tool',
  kind: 'write',
  group: 'control',
  description: `Deliver the final answer to the user — the only way to reply, and it ends the run. Not to be confused with \`ask_user\`, which requests input FROM the user.

Optional \`voice: { voice, emotion }\` also synthesizes the reply to speech (an audio player appears below the reply) — only when a voice reply is explicitly requested; the voice note in the reference message says where the ids are.
`,
  inputSchema: {
    type: 'object',
    properties: {
      message: {
        type: 'string',
        description:
          'The final reply to present to the user. Write it as a complete, self-contained answer in the output language.',
      },
      voice: {
        type: 'object',
        description:
          'Optional voice reply: when given, the message is also synthesized to speech.',
        properties: {
          voice: {
            type: 'string',
            enum: [...TTS_VOICES],
            description: 'TTS voice id.',
          },
          emotion: {
            type: 'string',
            enum: [...TTS_EMOTIONS],
            description: 'Emotional tone of the speech.',
            nullable: true,
          },
        },
        required: ['voice'],
        nullable: true,
      },
    },
    required: ['message'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      delivered: {
        type: 'boolean',
        description: 'Whether the message was delivered to the user.',
      },
    },
    required: ['delivered'],
  },
};
