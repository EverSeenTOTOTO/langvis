import { describe, it, expect } from 'vitest';
import { formatToolsToMarkdown } from '@/server/modules/agent/application/service/format-tools';
import type { Tool } from '@/server/modules/agent/domain/model/tool.base';

/** formatToolsToMarkdown 只读 .id 与 .config.{description,inputSchema,outputSchema}，故用最小桩。 */
function makeTool(overrides: Record<string, unknown> = {}): Tool {
  return {
    id: 'demo_tool',
    config: {
      description: 'A demo tool for testing.',
      inputSchema: {
        type: 'object',
        properties: {
          color: {
            type: 'string',
            enum: ['red', 'green', 'blue'],
            description: 'Pick a color.',
          },
          mood: {
            type: 'string',
            enum: ['happy', 'hate'],
            default: 'hate',
            description: 'A mood.',
          },
          speed: {
            type: 'number',
            minimum: 0.5,
            maximum: 2.0,
            default: 1.2,
            description: 'Speed.',
          },
          name: {
            type: 'string',
            maxLength: 100,
            description: 'A name.',
          },
          note: {
            type: 'string',
            description: 'No constraints here.',
          },
        },
        required: ['color'],
      },
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', description: 'result' },
        },
        required: ['ok'],
      },
    },
    ...overrides,
  } as unknown as Tool;
}

describe('formatToolsToMarkdown', () => {
  const tool = makeTool();

  describe('默认（id+desc）模式', () => {
    const md = formatToolsToMarkdown([tool]);

    it('只有 id 与 description', () => {
      expect(md).toContain('### demo_tool');
      expect(md).toContain('A demo tool for testing.');
    });

    it('不渲染任何 schema（表格/约束全不出现）', () => {
      expect(md).not.toContain('| Parameter | Required | Description |');
      expect(md).not.toContain('**Input:**');
      expect(md).not.toContain('**Output:**');
      expect(md).not.toContain('one of');
      expect(md).not.toContain('range [');
      expect(md).not.toContain('default ');
      expect(md).not.toContain('`red`');
      expect(md).not.toContain('- **');
    });
  });

  describe('detail 模式（id+desc+完整 schema）', () => {
    const md = formatToolsToMarkdown([tool], { detail: true });

    it('渲染 Input/Output 三列表', () => {
      expect(md).toContain('| Parameter | Required | Description |');
      expect(md).toContain('| color | Yes | Pick a color. |');
    });

    it('展开枚举全部值（不截断）', () => {
      expect(md).toContain('one of `red`, `green`, `blue`');
      expect(md).toContain('one of `happy`, `hate`');
    });

    it('required 属性带 (required) 标记', () => {
      expect(md).toContain('- **color** (required):');
      // 非_required 的 mood 不带该标记
      expect(md).toContain('- **mood**: one of');
    });

    it('range / number default / string default', () => {
      // JS 数字 2.0 === 2，渲染为 "2"（语义不变）
      expect(md).toContain('range [0.5, 2]');
      expect(md).toContain('default 1.2');
      expect(md).toContain('default `hate`');
    });

    it('maxLength 渲染为 max N chars', () => {
      expect(md).toContain('max 100 chars');
    });

    it('多约束用分号串联', () => {
      // mood: enum + string default
      expect(md).toContain('one of `happy`, `hate`; default `hate`');
      // speed: range + number default
      expect(md).toContain('range [0.5, 2]; default 1.2');
    });

    it('无约束属性不生成子弹', () => {
      expect(md).not.toContain('- **note**');
    });
  });

  describe('嵌套 schema 展开（object 属性与 array-of-object 元素）', () => {
    const nested = makeTool({
      id: 'nested_tool',
      config: {
        description: 'Nested schema tool.',
        inputSchema: {
          type: 'object',
          properties: {
            document: {
              type: 'object',
              properties: {
                title: { type: 'string', description: '文档标题' },
                metadata: { type: 'object' },
              },
              required: ['title'],
            },
            chunks: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  content: { type: 'string', description: 'chunk text' },
                  index: { type: 'number' },
                },
                required: ['content', 'index'],
              },
            },
          },
          required: ['document'],
        },
        outputSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
      },
    });
    const md = formatToolsToMarkdown([nested], { detail: true });

    it('object 属性递归为 document.* 行（required 跟随嵌套声明）', () => {
      expect(md).toContain('| document | Yes |  |');
      expect(md).toContain('| document.title | Yes | 文档标题 |');
      expect(md).toContain('| document.metadata | No |  |');
    });

    it('array-of-object 递归为 chunks[].* 行', () => {
      expect(md).toContain('| chunks[].content | Yes | chunk text |');
      expect(md).toContain('| chunks[].index | Yes |  |');
    });
  });
});
