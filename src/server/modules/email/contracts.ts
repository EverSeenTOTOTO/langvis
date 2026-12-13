import type { InboundEmailResult } from './domain/port/email.repository.port';

export type { InboundEmailResult };

export interface ArchiveEmailResult {
  emailId: string;
  conversationId: string;
}
