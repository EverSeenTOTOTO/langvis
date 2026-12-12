import type { StreamFrame, EnrichedEvent } from '@/shared/types/events';
import type { Transport } from '@/shared/transport';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import { Connection } from './connection';
import { ActiveRun } from './active-run';
import type { ConversationConfig } from '@/server/modules/conversation/contracts';
import type { ConversationContext } from '../../domain/model/context';
import type { StagePlan } from '@/server/shared/context';
import Logger from '@/server/utils/logger';

const logger = Logger.child({ source: 'ConversationSession' });

export class ConversationSession {
  private connection: Connection | undefined;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private events: ConversationEvent[] | undefined;
  private runtimeConfig: ConversationConfig | undefined;
  private stages: StagePlan | undefined;
  private maintenance:
    | { promise: Promise<void>; resolve: () => void }
    | undefined;
  // steering 排队：活跃 run 期间到达的 turnId（user_input 已落日志），
  // 本轮 RunCompleted 后按 FIFO 出队发起。
  private readonly queuedTurnIds: string[] = [];

  constructor(
    readonly conversationId: string,
    private readonly idleTimeout: number,
    private readonly onConnectionLost: () => void,
  ) {}

  get hasConnection(): boolean {
    return this.connection !== undefined;
  }

  // attach 传输（多标签可重复 attach）。首次 attach 建 Connection； attach 后对缓冲的活跃 run 补发 run_view（重连同一进程的活跃 run）。
  attachTransport(transport: Transport<StreamFrame>): void {
    if (!this.connection) {
      this.connection = new Connection(
        this.conversationId,
        this.idleTimeout,
        () => {
          // 连接自释放：先摘引用，再回调 registry（registry 的 disposeChat 会再 dispose 本对象，
          // 但 connection 已 undefined → session.dispose 内 connection?.dispose() 为 no-op，无重入循环）。
          this.connection = undefined;
          this.onConnectionLost();
        },
        // 有活跃 run 或在飞维护时拒绝 idle 释放——避免清掉事件缓冲/上下文/压缩导致孤儿化。
        () => this.activeRuns.size === 0 && !this.maintenance,
      );
    }
    this.connection.attach(transport);

    // `connected` is the first frame; the client resolves its connect on it.
    this.connection.send({ type: 'connected' });

    for (const run of this.activeRuns.values()) {
      this.connection.send(run.buildFrame());
      // run_view 快照之后补发滞留的 run_events 增量——增量消费者（CLI）断线期间的事件不丢。
      run.flushEvents();
      logger.info(`Replayed run_view (run ${run.runId})`, {
        chatId: this.conversationId,
        turnId: run.turnId,
      });
    }

    logger.info(`Transport attached`, { chatId: this.conversationId });
  }

  sendFrame(frame: StreamFrame): boolean {
    return this.connection?.send(frame) ?? false;
  }

  markIdle(): void {
    this.connection?.markIdle();
  }

  registerRun(turnId: string, runId: string): void {
    this.activeRuns.set(
      turnId,
      new ActiveRun(turnId, runId, f => this.sendFrame(f)),
    );
  }

  hasActiveRun(turnId: string): boolean {
    return this.activeRuns.has(turnId);
  }

  getChildRunEvents(childRunId: string): readonly EnrichedEvent[] | undefined {
    for (const run of this.activeRuns.values()) {
      const child = run.extractChildEvents(childRunId);
      if (child.length > 0) return child;
    }
    return undefined;
  }

  getRun(turnId: string): ActiveRun | undefined {
    return this.activeRuns.get(turnId);
  }

  runTurnIds(): string[] {
    return [...this.activeRuns.keys()];
  }

  /** 活跃 run 的 runId 集——孤儿对账判定"本进程仍在跑"。 */
  activeRunIds(): string[] {
    return [...this.activeRuns.values()].map(r => r.runId);
  }

  get hasNoRuns(): boolean {
    return this.activeRuns.size === 0;
  }

  handleRunEvent(turnId: string, event: EnrichedEvent): void {
    this.activeRuns.get(turnId)?.handleEvent(event);
  }

  flushRunView(turnId: string): void {
    this.activeRuns.get(turnId)?.flush();
  }

  removeRun(turnId: string): void {
    this.activeRuns.get(turnId)?.flush();
    this.activeRuns.delete(turnId);
  }

  enqueueTurn(turnId: string): void {
    this.queuedTurnIds.push(turnId);
  }

  /** FIFO 出队一个排队的 turn（无排队返回 undefined）。 */
  dequeueTurn(): string | undefined {
    return this.queuedTurnIds.shift();
  }

  get queuedTurnCount(): number {
    return this.queuedTurnIds.length;
  }

  activateContext(
    events: ConversationEvent[],
    runtimeConfig: ConversationConfig,
    stages: StagePlan,
  ): void {
    this.events = events;
    this.runtimeConfig = runtimeConfig;
    this.stages = stages;
  }

  updateRuntimeConfig(runtimeConfig: ConversationConfig): void {
    if (!this.runtimeConfig) return;
    this.runtimeConfig = runtimeConfig;
  }

  hasCtx(): boolean {
    return this.runtimeConfig !== undefined;
  }

  /** session 即 ctx：返回 this 经窄接口 ConversationContext（stage 只够到 events/runtimeConfig/stages）。 */
  getCtx(): ConversationContext {
    if (!this.runtimeConfig || !this.events || !this.stages) {
      throw new Error(
        `ConversationContext: ${this.conversationId} not activated (activateContext missing)`,
      );
    }
    return this as unknown as ConversationContext;
  }

  /** 事件日志镜像追加（轮次/生命周期/compact 行落库后）。仅已激活 ctx 生效。 */
  appendContextEvent(event: ConversationEvent): void {
    if (!this.events) return;
    this.events.push(event);
  }

  // turn-end 维护屏障：begin 在终态帧前、end 在维护完成后； awaitMaintenance 供 turn-start 等待在飞维护（永不 reject）。
  beginMaintenance(): void {
    let resolve!: () => void;
    const promise = new Promise<void>(r => {
      resolve = r;
    });
    this.maintenance = { promise, resolve };
  }

  endMaintenance(): void {
    this.maintenance?.resolve();
    this.maintenance = undefined;
  }

  awaitMaintenance(): Promise<void> {
    return (this.maintenance?.promise ?? Promise.resolve()).catch(() => {});
  }

  dispose(): void {
    this.endMaintenance();
    for (const run of this.activeRuns.values()) run.dispose();
    this.connection?.dispose();
    this.connection = undefined;
    this.activeRuns.clear();
    this.queuedTurnIds.length = 0;
    this.events = undefined;
    this.runtimeConfig = undefined;
    this.stages = undefined;
  }
}
