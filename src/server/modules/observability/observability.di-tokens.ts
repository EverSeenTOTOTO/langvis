// 跨限界上下文只经 symbol（项目约定：agent / job 不 import observability 的实现）。
export const OBSERVABILITY_PORT = Symbol('OBSERVABILITY_PORT');
export const RUN_RECORD_REPOSITORY = Symbol('RUN_RECORD_REPOSITORY');
export const RUN_QUERY_PORT = Symbol('RUN_QUERY_PORT');
export const LOG_READER = Symbol('LOG_READER');
