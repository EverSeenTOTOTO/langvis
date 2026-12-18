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
  description: `Deliver the final answer or result to the user. This is the ONLY way to reply to the user and ends the agent run.

**When to use:**
- You have the answer to the user's question (after reasoning and/or tool usage).
- A task is complete and you are reporting the outcome.
- No further tool calls are needed.

**Do NOT confuse with \`ask_user\`:**
- \`response_user\` — you GIVE the answer/result to the user (one-way, terminates the run).
- \`ask_user\` — you REQUEST input/confirmation FROM the user (two-way, pauses for a reply).

**Voice reply (optional):** attach \`voice: { voice, emotion }\` to also synthesize the reply to speech (rendered as an audio player below the reply). Only when a voice reply is explicitly requested; the available voice and emotion ids are listed in the reference message.

Always prefer \`response_user\` once you can answer; only use \`ask_user\` when you genuinely need information from the user to proceed.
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
