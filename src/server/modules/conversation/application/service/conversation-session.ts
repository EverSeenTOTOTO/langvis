import type { StreamFrame, EnrichedEvent } from '@/shared/types/events';
import type { Transport } from '@/shared/transport';
import { Connection } from './connection';
import { ActiveRun } from './active-run';
import type { Message } from '@/shared/types/entities';
import Logger from '@/server/utils/logger';
import type { ConversationConfig } from '@/server/modules/conversation/contracts';
import type { ConversationContext } from '../../domain/model/context';
import type { StagePlan } from '@/server/shared/context';

const logger = Logger.child({ source: 'ConversationSession' });

export class ConversationSession {
  private connection: Connection | undefined;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private messages: Message[] | undefined;
  private runtimeConfig: ConversationConfig | undefined;
  private stages: StagePlan | undefined;
  private maintenance:
    | { promise: Promise<void>; resolve: () => void }
    | undefined;
  // steering 排队：活跃 run 期间到达的 assistantMessageId（turn 已持久化），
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
        messageId: run.messageId,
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

  registerRun(messageId: string, runId: string): void {
    this.activeRuns.set(
      messageId,
      new ActiveRun(messageId, runId, f => this.sendFrame(f)),
    );
  }

  hasActiveRun(messageId: string): boolean {
    return this.activeRuns.has(messageId);
  }

  getRunEvents(messageId: string): readonly EnrichedEvent[] | undefined {
    return this.activeRuns.get(messageId)?.getEvents();
  }

  /** 活跃 run 的 live 投影文案（turn 收尾持久化用，免重 fold）。 */
  getFinalContent(messageId: string): string | undefined {
    return this.activeRuns.get(messageId)?.getFinalContent();
  }

  getChildRunEvents(childRunId: string): readonly EnrichedEvent[] | undefined {
    for (const run of this.activeRuns.values()) {
      const child = run.extractChildEvents(childRunId);
      if (child.length > 0) return child;
    }
    return undefined;
  }

  getRun(messageId: string): ActiveRun | undefined {
    return this.activeRuns.get(messageId);
  }

  runMessageIds(): string[] {
    return [...this.activeRuns.keys()];
  }

  get hasNoRuns(): boolean {
    return this.activeRuns.size === 0;
  }

  handleRunEvent(messageId: string, event: EnrichedEvent): void {
    this.activeRuns.get(messageId)?.handleEvent(event);
  }

  flushRunView(messageId: string): void {
    this.activeRuns.get(messageId)?.flush();
  }

  removeRun(messageId: string): void {
    this.activeRuns.get(messageId)?.flush();
    this.activeRuns.delete(messageId);
  }

  enqueueTurn(assistantMessageId: string): void {
    this.queuedTurnIds.push(assistantMessageId);
  }

  /** FIFO 出队一个排队的 turn（无排队返回 undefined）。 */
  dequeueTurn(): string | undefined {
    return this.queuedTurnIds.shift();
  }

  get queuedTurnCount(): number {
    return this.queuedTurnIds.length;
  }

  activateContext(
    messages: Message[],
    runtimeConfig: ConversationConfig,
    stages: StagePlan,
  ): void {
    this.messages = messages;
    this.runtimeConfig = runtimeConfig;
    this.stages = stages;
  }

  updateRuntimeConfig(runtimeConfig: ConversationConfig): void {
    if (!this.runtimeConfig) return;
    this.runtimeConfig = runtimeConfig;
  }

  /** 消息投影镜像：按 id 原位替换（placeholder 内容更新），缺则按落库序追加（轮次行）。仅已激活 ctx 生效。 */
  upsertContextRow(row: Message): void {
    if (!this.messages) return;
    const idx = this.messages.findIndex(m => m.id === row.id);
    if (idx >= 0) this.messages[idx] = row;
    else this.messages.push(row);
  }

  hasCtx(): boolean {
    return this.runtimeConfig !== undefined;
  }

  /** session 即 ctx：返回 this 经窄接口 ConversationContext（stage 只够到 messages/runtimeConfig/stages）。 */
  getCtx(): ConversationContext {
    if (!this.runtimeConfig || !this.messages || !this.stages) {
      throw new Error(
        `ConversationContext: ${this.conversationId} not activated (activateContext missing)`,
      );
    }
    return this as unknown as ConversationContext;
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
    this.messages = undefined;
    this.runtimeConfig = undefined;
    this.stages = undefined;
  }
}
