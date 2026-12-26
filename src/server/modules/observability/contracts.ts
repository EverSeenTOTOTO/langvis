// 可观测性 BC 公共面：跨 BC 只经这里拿端口类型与空实现（铁律 5：别的 BC 不 import 本 BC 的 domain）。
export {
  OBSERVABILITY_PORT,
  RUN_RECORD_REPOSITORY,
  RUN_QUERY_PORT,
  LOG_READER,
} from './observability.di-tokens';
export {
  nullObservability,
  type ObservabilityPort,
  type RunOutcome,
  type RunStartInfo,
} from './domain/port/observability.port';
