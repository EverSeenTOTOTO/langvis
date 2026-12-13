import http from 'node:http';

export interface SseResult {
  frames: Array<Record<string, unknown>>;
  aborted: boolean;
}

/** 原生 http 读 SSE:收集 data: 帧,直到 shouldStop 返回 true / abortMs 到期 / 服务端结束。 */
export function readSse(
  url: string,
  cookie: string,
  opts: {
    shouldStop?: (frames: Array<Record<string, unknown>>) => boolean;
    /** 每收一帧回调(测试据此放行后续动作,如"观众已挂上再取消")。 */
    onFrame?: (frame: Record<string, unknown>) => void;
    abortMs?: number;
  } = {},
): Promise<SseResult> {
  return new Promise(resolve => {
    const frames: Array<Record<string, unknown>> = [];
    let settled = false;
    const finish = (aborted: boolean) => {
      if (settled) return;
      settled = true;
      resolve({ frames, aborted });
    };
    const req = http.get(
      url,
      { headers: { cookie, accept: 'text/event-stream' } },
      res => {
        res.setEncoding('utf-8');
        let buffer = '';
        res.on('data', (data: string) => {
          buffer += data;
          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            for (const line of block.split('\n')) {
              if (line.startsWith('data: ')) {
                try {
                  const frame = JSON.parse(line.slice(6)) as Record<
                    string,
                    unknown
                  >;
                  frames.push(frame);
                  opts.onFrame?.(frame);
                } catch {
                  // 非 JSON 帧忽略
                }
              }
            }
          }
          if (opts.shouldStop?.(frames)) {
            req.destroy();
            finish(true);
          }
        });
        res.on('end', () => finish(false));
        res.on('error', () => finish(true));
      },
    );
    req.on('error', () => finish(true));
    if (opts.abortMs) {
      setTimeout(() => {
        req.destroy();
        finish(true);
      }, opts.abortMs).unref();
    }
  });
}
