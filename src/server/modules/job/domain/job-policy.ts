// 作业的全部时限与容量参数,一处声明(基线 jobs §5 可运维):改一处全局生效,默认值即历史取值。
// 可观测落地后,用真实作业的时长与失败分布校准这里。
const envMaxConcurrent = Number(process.env.LANGVIS_MAX_CONCURRENT_JOBS);

export const jobPolicy = Object.freeze({
  /** 租约:运行中的作业靠定期续租表明持有者还活着;到期未续视为已死,由看门狗收尾。 */
  leaseMs: 10_000,
  heartbeatMs: 3_000,
  /** 调度器:信号之外的低频清扫兜底(别的实例入队的、或入队方在认领前挂掉的);每次认领的批量。 */
  sweepMs: 1_000,
  claimBatch: 8,
  /** 单实例并发的运行中作业上限(环境变量可调)。 */
  maxConcurrent:
    Number.isFinite(envMaxConcurrent) && envMaxConcurrent > 0
      ? envMaxConcurrent
      : 4,
  /** 看门狗清扫间隔。 */
  watchdogMs: 5_000,
  /** 跨实例控制面请求、通道就绪的等待上限。 */
  controlRequestTimeoutMs: 3_000,
  channelsReadyTimeoutMs: 10_000,
  /** 作业流:终态后的保留窗口(窗口内重连仍可续传到终态,过期后走快照);长度上限只防异常膨胀;阻塞读节律。 */
  streamTtlSeconds: 24 * 60 * 60,
  streamMaxLen: 20_000,
  readBlockMs: 250,
  /** 空闲连接:保活注释间隔;空闲超过 idleCloseMs 回收连接(每条连接独占一条阻塞读,不该被闲置会话长期占着)。 */
  keepaliveMs: 20_000,
  idleCloseMs: 10 * 60_000,
  idleSleepMs: 1_000,
  /** 会话无作业多久后回收本实例上它的后台任务(进程内资源,不跨实例)。 */
  backgroundIdleMs: 10 * 60 * 1000,
  /** 优雅停机留给运行中作业收尾的时间。 */
  shutdownGraceMs: 3_000,
});
