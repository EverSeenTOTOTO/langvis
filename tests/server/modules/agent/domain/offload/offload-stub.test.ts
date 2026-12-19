import { describe, it, expect } from 'vitest';
import {
  cappedObservation,
  offloadMarker,
} from '@/server/modules/agent/domain/offload/offload-stub';

// 写入时限流的桩:头部预览 + 落盘指引;untrusted 正文的标签保持平衡。

const stub = {
  $cached: '.langvis/offload/bash-cat__fc_1a2b3c4d',
  $size: 524288,
};
const PREVIEW = 1536;

describe('cappedObservation', () => {
  it('长正文只留头部预览并标注截断,后接取用指引(rg 优先、sed 看范围、禁整读)', () => {
    const body = 'line-1\n' + 'x'.repeat(PREVIEW * 2);
    const out = cappedObservation(body, stub, 'bash-cat', false, PREVIEW);
    expect(out.startsWith('line-1\n')).toBe(true);
    expect(out).toContain('…(truncated)');
    expect(out).toContain(offloadMarker(stub, 'bash-cat'));
    expect(out).not.toContain('x'.repeat(PREVIEW));
    expect(out).toContain(
      'rg -n "<keyword>" -C3 .langvis/offload/bash-cat__fc_1a2b3c4d',
    );
    expect(out).toContain('Do NOT cat the whole file');
    expect(out).not.toContain('<untrusted_content>');
  });

  it('untrusted:预览在标签内、指引在标签外', () => {
    const out = cappedObservation(
      '<script>x</script>',
      stub,
      '',
      true,
      PREVIEW,
    );
    expect(out).toBe(
      `<untrusted_content>\n<script>x</script>\n</untrusted_content>\n${offloadMarker(stub, '')}`,
    );
  });

  it('指引含路径、体积与 hint;无 hint 不留空括号', () => {
    const marker = offloadMarker(stub, 'web_fetch-example');
    expect(marker).toContain(
      '[offloaded to file .langvis/offload/bash-cat__fc_1a2b3c4d]',
    );
    expect(marker).toContain('(web_fetch-example) size=524288B');
    expect(offloadMarker(stub, '')).not.toContain('()');
  });
});
