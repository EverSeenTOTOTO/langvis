import { diag, DiagConsoleLogger, DiagLogLevel } from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { NetInstrumentation } from '@opentelemetry/instrumentation-net';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { WinstonInstrumentation } from '@opentelemetry/instrumentation-winston';
import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';

// OTLP env 已由 load-env（index.ts 第一 import）就位；本文件排在 load-env 之后、
// 其余业务 import 之前——插桩 require-hook 先于业务模块加载（Node ESM→CJS interop 保留 require 链）。
let started: NodeSDK | undefined;

function initTracing(): void {
  if (process.env.NODE_ENV === 'test') return;
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return;

  diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.WARN);

  started = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME ?? 'langvis',
      [ATTR_SERVICE_VERSION]: process.env.npm_package_version ?? 'unknown',
      'deployment.environment': process.env.NODE_ENV ?? 'development',
    }),
    contextManager: new AsyncLocalStorageContextManager(),
    // 显式装本栈用得上的插桩（fs/dns 噪音大不装）：http=server span+http 指标、express=中间件层
    // span、winston=日志关联+OTLP transport、runtime-node=eventloop/heap 指标、pg/net=db/tcp span。
    instrumentations: [
      new HttpInstrumentation(),
      new ExpressInstrumentation(),
      new WinstonInstrumentation(),
      new RuntimeNodeInstrumentation(),
      new PgInstrumentation(),
      new NetInstrumentation(),
    ],
  });
  started.start();
}

initTracing();

export async function shutdownTracing(): Promise<void> {
  if (started) await started.shutdown();
}
