import { Module } from '@nestjs/common';
import { EmailService } from './application/service/email.service';
import { EmailController } from './email.controller';
import { EmailRepository } from './infrastructure/persistence/email.repository';
import { EMAIL_REPOSITORY } from './email.di-tokens';
import { ConversationModule } from '@/server/modules/conversation/conversation.module';

// 邮件归档 = 建会话 + 起 turn(经会话端口);生成的执行归作业脊柱,由调度器周期认领。
@Module({
  imports: [ConversationModule],
  controllers: [EmailController],
  providers: [
    EmailRepository,
    { provide: EMAIL_REPOSITORY, useExisting: EmailRepository },
    EmailService,
  ],
})
export class EmailModule {}
