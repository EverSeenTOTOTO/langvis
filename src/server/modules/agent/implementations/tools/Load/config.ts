import type { ToolConfig } from '@/shared/types';
import { ToolIds } from '@/shared/constants';

export interface LoadInput {
  skill?: string;
  tool?: string;
}

export interface LoadOutput {
  handle: string;
  chars: number;
}

export const config: ToolConfig<LoadInput, LoadOutput> = {
  name: 'load',
  kind: 'read',
  group: 'control',
  description:
    'Load a resource into the conversation. `skill=<id>` loads the step-by-step instructions of a skill from the skills list; `tool=<id>` loads the full parameters of a tool from the tools list. Loaded content stays available for the rest of the conversation — loading it again is a no-op. This must be the only tool call in a response.',
  inputSchema: {
    type: 'object',
    properties: {
      skill: {
        type: 'string',
        nullable: true,
        description: 'Skill id from the skills list',
      },
      tool: {
        type: 'string',
        nullable: true,
        description: 'Tool id from the tools list',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      handle: {
        type: 'string',
        description: 'Resource handle (skill:<id> or tool:<id>)',
      },
      chars: {
        type: 'number',
        description: 'Length of the loaded content',
      },
    },
    required: ['handle', 'chars'],
  },
};

export const id = ToolIds.LOAD;
