// 可观测性的全部阈值与开关，集中声明、带默认值（基线 §8）；环境变量覆盖只有第一项。
export const observabilityPolicy = Object.freeze({
  /** 超过即记为慢查询（ms）；0 关闭。 */
  slowQueryMs: Number(process.env.LANGVIS_SLOW_QUERY_MS ?? 200),
  slowQueriesPerStep: 10,
  slowQuerySqlMaxChars: 200,
  /** 解析失败原文的截断上限（字符）。 */
  rawTextMaxChars: 65_536,
  /** 失败日志里保留的堆栈行数：其余只报条数——agent 读日志时不必吞下整段框架栈。 */
  errorStackMaxLines: 20,
  /** 终态刷写的等待上限（ms）：超时就放弃剩余行、标 incomplete，作业照常终态。 */
  flushTimeoutMs: 2000,
  samplerIntervalMs: 10_000,
  instanceTtlSeconds: 30,
  eventLoopResolutionMs: 20,
  /** HTTP 计数的路由模板上限（按次数淘汰）。 */
  httpRoutesMax: 200,
  logQueryMaxFiles: 168,
  logQueryMaxEntries: 1000,
  logQueryMaxWindowDays: 7,
  statsMaxGroups: 500,
  statsDefaultDays: 7,
  tracesDefaultHours: 24,
});
