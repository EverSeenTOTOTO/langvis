import { ToolConfig } from '@/shared/types';

export const config: ToolConfig<
  {
    message: string;
    formSchema: Record<string, unknown>;
    timeout?: number;
  },
  {
    submitted: boolean;
    data?: Record<string, unknown>;
  }
> = {
  name: 'AskUser Tool',
  kind: 'write',
  group: 'control',
  untrustedOutput: true,
  description: `Pause the agent and show the user a form; the run resumes with the submitted values. Use it for confirmations, choices among options, multi-selection, missing information, or approval of sensitive operations. Put the question itself in \`message\`.

\`formSchema\` is a JSON Schema object whose fields live in \`properties\`, e.g. \`{"type":"object","properties":{"confirmed":{"type":"boolean","title":"Confirm?"}}}\`. A string field with \`enum\` renders as a single select (an entry may be \`{label, value}\`); an array field with \`enum\` as a multi-select.`,
  inputSchema: {
    type: 'object',
    properties: {
      message: {
        type: 'string',
        description:
          'A clear message explaining what input is needed from the user.',
      },
      formSchema: {
        type: 'object',
        description: `JSON Schema describing the form. MUST be type "object" with fields in "properties".`,
      },
      timeout: {
        type: 'number',
        default: 3600000,
        description:
          'Maximum time to wait for user input in milliseconds. Default is 1 hour.',
        nullable: true,
      },
    },
    required: ['message', 'formSchema'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      submitted: {
        type: 'boolean',
        description: 'Whether the user submitted the form.',
      },
      data: {
        type: 'object',
        description: 'The form data submitted by the user.',
        nullable: true,
      },
    },
    required: ['submitted'],
  },
};
