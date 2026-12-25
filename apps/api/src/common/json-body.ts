/**
 * The JSON body parser, and what a body it refuses is answered with.
 *
 * The parser's own errors are not Nest exceptions, so without this most of them reach
 * the filter unmapped and answer 500. Its messages are not sent either: the one for
 * malformed JSON quotes the body, which can hold a password.
 */
import { HttpException, HttpStatus } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { codeForHttpStatus } from '@links/shared';
import type { NextFunction, Request, Response } from 'express';

import { JSON_BODY_LIMIT_BYTES } from '../config/boot';

const MESSAGES: Readonly<Record<number, string>> = {
  [HttpStatus.BAD_REQUEST]: 'The request body could not be read as JSON.',
  [HttpStatus.PAYLOAD_TOO_LARGE]: `The request body is over the limit of ${String(JSON_BODY_LIMIT_BYTES / 1024)} KB.`,
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE]:
    'The request body has a charset or a content encoding this server does not read. Send JSON in UTF-8.',
};

/** Call it before any other middleware: it answers for every error raised so far. */
export function useJsonBody(app: NestExpressApplication): void {
  app.useBodyParser('json', { limit: JSON_BODY_LIMIT_BYTES });
  app.use((error: { status?: number }, _req: Request, _res: Response, next: NextFunction) => {
    const status = error.status ?? HttpStatus.INTERNAL_SERVER_ERROR;
    const message = MESSAGES[status];
    if (message === undefined) {
      next(error);
      return;
    }
    next(new HttpException({ code: codeForHttpStatus(status) ?? 'INVALID', message }, status));
  });
}
