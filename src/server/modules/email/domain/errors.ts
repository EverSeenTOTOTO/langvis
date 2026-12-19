import { ExceptionBase } from '@/server/shared/exceptions/exception.base';

export class EmailNotFoundError extends ExceptionBase {
  readonly code = 'EMAIL_NOT_FOUND';
  readonly statusCode = 404;
  constructor(id: string) {
    super(`Email ${id} not found`);
  }
}
