/** 作业脊柱的进程内健康值：队列深度每次清扫刷新，看门狗收回时记一次；健康快照读它。 */
export const jobHealth = {
  queueDepth: 0,
  lastReclaimedAt: null as Date | null,
};
