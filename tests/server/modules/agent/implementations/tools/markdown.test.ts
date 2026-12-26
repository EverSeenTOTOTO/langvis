import { describe, expect, it } from 'vitest';
import {
  buildMarkdown,
  fileNameFor,
  normalizeCategoryPath,
  slugifyTitle,
} from '@/server/modules/agent/implementations/tools/DocumentArchive/markdown';

const category = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as { category?: string }).category;
  }
  return undefined;
};

describe('normalizeCategoryPath —— 路径在写之前就必须干净', () => {
  it('接受一层到三层，容忍多余空白与斜杠', () => {
    expect(normalizeCategoryPath('技术/前端')).toEqual(['技术', '前端']);
    expect(normalizeCategoryPath(' 技术 / 前端 / 状态管理 ')).toEqual([
      '技术',
      '前端',
      '状态管理',
    ]);
    expect(normalizeCategoryPath('/邮件/')).toEqual(['邮件']);
  });

  it('前导斜杠视为从仓库根起算，不当作绝对路径', () => {
    expect(normalizeCategoryPath('/etc/passwd')).toEqual(['etc', 'passwd']);
  });

  it.each([
    ['空字符串', ''],
    ['相对段', '技术/../邮件'],
    ['超过三层', 'a/b/c/d'],
    ['非法字符', '技术:前端'],
    ['控制字符', '技术\n前端'],
  ])('%s → invalid_category', (_label, input) => {
    expect(category(() => normalizeCategoryPath(input))).toBe(
      'invalid_category',
    );
  });
});

describe('文件名', () => {
  it('标题去标点、折叠空白、保留中文，限 80 字符', () => {
    expect(slugifyTitle('React 19：useOptimistic 怎么用？!')).toBe(
      'React 19useOptimistic 怎么用',
    );
    expect(slugifyTitle('   ')).toBe('untitled');
    expect(slugifyTitle('长'.repeat(200))).toHaveLength(80);
  });

  it('同分类重名时追加来源短哈希，否则用标题', () => {
    expect(fileNameFor('标题', 'https://x', [])).toBe('标题.md');
    const withHash = fileNameFor('标题', 'https://x', ['标题.md']);
    expect(withHash).toMatch(/^标题-[0-9a-f]{6}\.md$/);
    // 同一来源再次归档：哈希稳定，落回同一个文件名
    expect(fileNameFor('标题', 'https://x', ['标题.md'])).toBe(withHash);
  });
});

describe('buildMarkdown —— frontmatter 字段固定，空值不写', () => {
  it('写出完整字段，正文在其后', () => {
    const md = buildMarkdown(
      {
        title: 'A',
        sourceType: 'email',
        sourceId: 'mail_1',
        archivedAt: '2026-12-26T00:00:00.000Z',
        sender: 'someone@example.com',
        attachments: ['a.pdf'],
        alsoBelongs: ['技术/前端'],
      },
      '  正文\n',
    );
    expect(md).toContain('title: A');
    expect(md).toContain('sourceType: email');
    expect(md).toContain('sourceId: mail_1');
    expect(md).toContain('sender: someone@example.com');
    expect(md).toContain('- a.pdf');
    expect(md).toContain('- 技术/前端');
    expect(md.trimEnd().endsWith('正文')).toBe(true);
    expect(md.indexOf('正文')).toBeGreaterThan(md.indexOf('archivedAt'));
  });

  it('可选字段为空时整个字段不出现', () => {
    const md = buildMarkdown(
      {
        title: 'A',
        sourceType: 'web',
        sourceId: 'https://x',
        archivedAt: '2026-12-26T00:00:00.000Z',
        sender: '',
        attachments: [],
        alsoBelongs: [],
      },
      'body',
    );
    expect(md).not.toContain('sender');
    expect(md).not.toContain('attachments');
    expect(md).not.toContain('alsoBelongs');
  });
});
