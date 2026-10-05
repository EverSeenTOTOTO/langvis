import { Inject } from '@nestjs/common';
import { CommandBus, CommandHandler, EventBus } from '@nestjs/cqrs';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry.port';
import { MODEL_REGISTRY_PORT } from '@/server/infrastructure/model-registry.port';
import type { Conversation } from '@/shared/types/entities';
import { EmailService } from '../service/email.service';
import { CreateConversationCommand } from '@/server/modules/conversation/contracts';
import {
  ArchiveEmailCommand,
  type ArchiveEmailResult,
  EmailArchived,
  type EmailArchivedPayload,
} from '../../contracts';
import { EmailNotFoundError } from '../../domain/errors';

@CommandHandler(ArchiveEmailCommand)
export class ArchiveEmailHandler {
  constructor(
    @Inject(EmailService)
    private readonly emailService: EmailService,
    @Inject(CommandBus)
    private readonly commandBus: CommandBus,
    @Inject(MODEL_REGISTRY_PORT)
    private readonly modelRegistry: ModelRegistryPort,
    @Inject(EventBus)
    private readonly eventBus: EventBus,
  ) {}

  async execute(command: ArchiveEmailCommand): Promise<ArchiveEmailResult> {
    const { emailId, userId } = command;

    const email = await this.emailService.getById(emailId);
    if (!email) {
      throw new EmailNotFoundError(emailId);
    }

    await this.emailService.markArchived(emailId);

    // 同步建会话以返回 id 给调用方；重活（缓存 body + 起 run）经 EmailArchived 事件异步做。
    const defaultModel = this.modelRegistry.getDefaultModel('chat');
    const conversation = await this.commandBus.execute<Conversation>(
      new CreateConversationCommand(
        `归档邮件: ${email.subject}`,
        userId,
        { model: { modelId: defaultModel?.id } },
        null,
        'Email Archive',
      ),
    );

    this.eventBus.publish(
      new EmailArchived(emailId, {
        userId,
        emailId,
        conversationId: conversation.id,
        emailSubject: email.subject,
        emailContent: email.content,
        emailFrom: email.from,
        emailFromName: email.fromName,
        emailSentAt: email.sentAt.toISOString(),
      } satisfies EmailArchivedPayload),
    );

    return { emailId, conversationId: conversation.id };
  }
}
