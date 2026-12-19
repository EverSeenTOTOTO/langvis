import { ToolConfig } from '@/shared/types';

export type ResponseFormat = 'concise' | 'detailed';

export type RenderMode = 'auto' | 'static' | 'browser';

export interface WebFetchInput {
  url: string;
  timeout?: number;
  retry?: number;
  response_format?: ResponseFormat;
  render?: RenderMode;
}

export interface WebFetchOutputConcise {
  title: string;
  content: string;
}

export interface WebFetchOutputDetailed {
  title: string;
  content: string;
  excerpt: string;
  author: string | null;
  siteName: string | null;
  url: string;
}

export type WebFetchOutput = WebFetchOutputConcise | WebFetchOutputDetailed;

export const config: ToolConfig<WebFetchInput, WebFetchOutput> = {
  name: 'web_fetch',
  kind: 'read',
  group: 'core',
  untrustedOutput: true,
  description:
    'Fetch and extract main content from a web page URL; choose concise (default) or detailed output via response_format.',
  inputSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'HTTP/HTTPS URL of the page.',
      },
      timeout: {
        type: 'number',
        default: 30000,
        description: 'Request timeout in ms. Default 30000.',
        nullable: true,
      },
      retry: {
        type: 'number',
        default: 0,
        description: 'Retry attempts on failure. Default 0.',
        nullable: true,
      },
      render: {
        type: 'string',
        enum: ['auto', 'static', 'browser'],
        default: 'auto',
        description:
          '"auto" (default): fetch first, headless browser if the content is sparse. "static": fetch only — fast, may miss JS-rendered content. "browser": headless browser — reliable, slower.',
        nullable: true,
      },
      response_format: {
        type: 'string',
        enum: ['concise', 'detailed'],
        default: 'concise',
        description:
          '"concise" (default): title + content. "detailed": all metadata.',
        nullable: true,
      },
    },
    required: ['url'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: 'The title of the article or page.',
      },
      content: {
        type: 'string',
        description: 'The main text content in markdown format.',
      },
      excerpt: {
        type: 'string',
        nullable: true,
        description:
          'A short excerpt or summary of the article (detailed only).',
      },
      author: {
        type: 'string',
        nullable: true,
        description: 'The author name (detailed only).',
      },
      siteName: {
        type: 'string',
        nullable: true,
        description: 'The name of the website or publication (detailed only).',
      },
      url: {
        type: 'string',
        nullable: true,
        description: 'The original URL that was fetched (detailed only).',
      },
    },
    required: ['title', 'content'],
  },
};
