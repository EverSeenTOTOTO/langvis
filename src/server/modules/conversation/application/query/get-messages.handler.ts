import { Inject } from '@nestjs/common';
import { QueryHandler } from '@nestjs/cqrs';
import { CONVERSATION_EVENT_REPOSITORY } from '../../conversation.di-tokens';
import type { ConversationEventRepositoryPort } from '../../domain/port/conversation-event.repository.port';
import { projectBubbles } from '@/server/shared/context';
import { GetMessagesQuery } from '../../contracts';

const MESSAGE_TAG_RE = /<message>([\s\S]*?)<\/message>/;
const ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&amp;': '&',
};

/** 终稿信封(response_user <message> 体)解包为纯文本气泡;非终稿信封原样透出。 */
function unwrapFinal(content: string): string {
  const m = content.match(MESSAGE_TAG_RE);
  if (!m) return content;
  return m[1]!.replace(/&(?:lt|gt|quot|apos|amp);/g, e => ENTITIES[e] ?? e);
}

// 读模型组装:事件日志 → 气泡投影(user=user_input;assistant=turn 末条输出解信封,
// 空转降级 run_ended.reason)。steps/status/audio 等 run 派生字段不再输出(CLI 剥弃)。
@QueryHandler(GetMessagesQuery)
export class GetMessagesHandler {
  constructor(
    @Inject(CONVERSATION_EVENT_REPOSITORY)
    private eventRepo: ConversationEventRepositoryPort,
  ) {}

  async execute(query: GetMessagesQuery) {
    const events = await this.eventRepo.findByConversationId(
      query.conversationId,
    );
    return projectBubbles(events, { unwrap: unwrapFinal });
  }
}
