import { ExceptionBase } from '@/server/shared/exceptions/exception.base';

export class ConversationNotFoundError extends ExceptionBase {
  readonly code = 'CONVERSATION_NOT_FOUND';
  readonly statusCode = 404;
  constructor(id: string) {
    super(`Conversation ${id} not found`);
  }
}

export class MessageNotFoundError extends ExceptionBase {
  readonly code = 'MESSAGE_NOT_FOUND';
  readonly statusCode = 404;
  constructor(id: string) {
    super(`Message ${id} not found`);
  }
}

export class DuplicateRunError extends ExceptionBase {
  readonly code = 'DUPLICATE_RUN';
  readonly statusCode = 409;
  constructor(messageId: string) {
    super(`Message ${messageId} already has an active run`);
  }
}

export class TurnNotRetryableError extends ExceptionBase {
  readonly code = 'TURN_NOT_RETRYABLE';
  readonly statusCode = 409;
  constructor(messageId: string) {
    super(
      `Message ${messageId} is not the latest turn — only the latest turn can be retried`,
    );
  }
}

export class RunInFlightError extends ExceptionBase {
  readonly code = 'RUN_IN_FLIGHT';
  readonly statusCode = 409;
  constructor(conversationId: string) {
    super(`Run in flight for conversation ${conversationId}`);
  }
}
