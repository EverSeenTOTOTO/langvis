import { Inject } from '@nestjs/common';
import { CommandHandler } from '@nestjs/cqrs';
import { ChatService } from '../service/chat.service';
import { SessionManager } from '../service/session-manager';
import type { AgentPromptPort } from '@/server/modules/agent/agent.di-tokens';
import { AGENT_PROMPT_PORT } from '@/server/modules/agent/agent.di-tokens';
import { ConversationActivateCommand } from '../../contracts';
import { convStages } from '@/server/shared/context';
import { TraceContext } from '@/server/utils/trace-context';

@CommandHandler(ConversationActivateCommand)
export class ConversationActivateHandler {
  constructor(
    @Inject(ChatService)
    private chatService: ChatService,
    @Inject(AGENT_PROMPT_PORT)
    private readonly agentService: AgentPromptPort,
    @Inject(SessionManager)
    private readonly sessionManager: SessionManager,
  ) {}

  async execute(command: ConversationActivateCommand): Promise<void> {
    const { conversationId, userId } = command;
    if (TraceContext.get()) TraceContext.update({ conversationId });

    // ensure
    await this.chatService.requireConversation(conversationId, userId);

    const systemPrompt = await this.agentService.getSystemPrompt();

    await this.chatService.activate({
      conversationId,
      userId,
      systemPrompt,
    });

    // 激活会话上下文：一次性灌入当前消息 + 解析后的 runtimeConfig + 解析 transform 管道。
    const [messages, runtimeConfig] = await Promise.all([
      this.chatService.getConversationMessages(conversationId),
      this.chatService.resolveConversationConfig(conversationId),
    ]);
    if (!runtimeConfig) return;

    this.sessionManager.activateContext(
      conversationId,
      messages,
      runtimeConfig,
    );

    // Attach the transport before the activated-phase transforms (absent for
    // background re-activations with no client).
    if (command.transport) {
      await this.sessionManager.initSession(conversationId, command.transport);
    }

    // activated-phase transform（usage 基线等）。激活先于任何 turn，无需屏障。
    const ctx = this.sessionManager.getCtx(conversationId);
    for await (const frame of convStages(ctx, 'activated')) {
      if (frame) this.sessionManager.sendFrame(conversationId, frame);
    }
  }
}
