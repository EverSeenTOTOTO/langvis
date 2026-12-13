import { meter } from '@/server/utils/otel';

let queueDepth = 0;

// 作业脊柱指标(经既有 NodeSDK 的 OTLP 导出;未配 provider 时为 noop)。
export const jobMetrics = {
  terminal: meter.createCounter('langvis.jobs.terminal', {
    description: '作业终态计数(按 status)',
  }),
  retryCreated: meter.createCounter('langvis.jobs.retry_created', {
    description: '用户发起的重试次数',
  }),
  leaseReclaimed: meter.createCounter('langvis.jobs.lease_reclaimed', {
    description: '看门狗收敛的过期租约数',
  }),
  resyncs: meter.createCounter('langvis.stream.resyncs', {
    description: '无法按游标续传而下发 resync 的次数',
  }),
  upstreamErrors: meter.createCounter('langvis.upstream.errors', {
    description: '上游 LLM 调用失败(按 error code)',
  }),
  ttftMs: meter.createHistogram('langvis.job.ttft_ms', {
    description: '首 token 延迟',
    unit: 'ms',
  }),
  durationMs: meter.createHistogram('langvis.job.duration_ms', {
    description: '作业总时长',
    unit: 'ms',
  }),
  setQueueDepth(n: number): void {
    queueDepth = n;
  },
};

meter
  .createObservableGauge('langvis.jobs.queue_depth', {
    description: '待认领的 pending 作业数(本实例最近一次清扫)',
  })
  .addCallback(obs => obs.observe(queueDepth));
