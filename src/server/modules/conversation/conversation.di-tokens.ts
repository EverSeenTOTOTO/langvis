import type { Request, Response } from 'express';
import type { Transport } from '@/shared/transport';
import type { StreamFrame } from '@/shared/types/events';

export const CONVERSATION_REPOSITORY = Symbol('CONVERSATION_REPOSITORY');
export const CONVERSATION_EVENT_REPOSITORY = Symbol(
  'CONVERSATION_EVENT_REPOSITORY',
);

export type SseTransportFactory = (
  req: Request,
  res: Response,
) => Transport<StreamFrame>;

export const SSE_TRANSPORT_FACTORY = Symbol('SSE_TRANSPORT_FACTORY');
