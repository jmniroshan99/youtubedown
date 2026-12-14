import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';

export function fail(status: number, code: string, message: string): never {
  throw new HttpException({ error: { code, message } }, status);
}

@Catch()
export class ApiErrors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse();
    const parserError = error as { type?: string; status?: number } | null;
    if (parserError?.type === 'entity.parse.failed' && parserError.status === 400) {
      response.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Send a valid JSON request body.' } });
      return;
    }
    if (parserError?.type === 'entity.too.large' && parserError.status === 413) {
      response.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'The request body is too large.' } });
      return;
    }
    if (error instanceof HttpException) {
      const body = error.getResponse();
      const detail = typeof body === 'object' && 'error' in body ? body.error : null;
      const envelope = detail && typeof detail === 'object' && 'code' in detail && 'message' in detail;
      response.status(error.getStatus()).json(envelope ? body : {
        error: { code: error.getStatus() === 400 ? 'INVALID_REQUEST' : 'REQUEST_FAILED',
          message: error.getStatus() === 400 ? 'The request body or parameters are invalid.' : error.message },
      });
    } else {
      // Do not log source URLs, bearer tokens, provider payloads, or server secrets.
      console.error('API request failed:', error instanceof Error ? error.name : 'UnknownError');
      response.status(503).json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'The service is temporarily unavailable. Please try again shortly.' } });
    }
  }
}
