import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  invalidParams?: Array<{ name: string; reason: string }>;
  timestamp: string;
}

const STATUS_TITLES: Record<number, string> = {
  [HttpStatus.BAD_REQUEST]: 'Bad Request',
  [HttpStatus.UNAUTHORIZED]: 'Unauthorized',
  [HttpStatus.FORBIDDEN]: 'Forbidden',
  [HttpStatus.NOT_FOUND]: 'Not Found',
  [HttpStatus.CONFLICT]: 'Conflict',
  [HttpStatus.PRECONDITION_FAILED]: 'Precondition Failed',
  [HttpStatus.UNPROCESSABLE_ENTITY]: 'Unprocessable Entity',
  [HttpStatus.TOO_MANY_REQUESTS]: 'Too Many Requests',
  [HttpStatus.INTERNAL_SERVER_ERROR]: 'Internal Server Error',
  [HttpStatus.BAD_GATEWAY]: 'Bad Gateway',
  [HttpStatus.SERVICE_UNAVAILABLE]: 'Service Unavailable',
  [HttpStatus.GATEWAY_TIMEOUT]: 'Gateway Timeout',
  [HttpStatus.PAYMENT_REQUIRED]: 'Payment Required',
  [HttpStatus.GONE]: 'Gone',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'Payload Too Large',
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE]: 'Unsupported Media Type',
};

const STATUS_SLUGS: Record<number, string> = {
  [HttpStatus.BAD_REQUEST]: 'bad-request',
  [HttpStatus.UNAUTHORIZED]: 'unauthorized',
  [HttpStatus.FORBIDDEN]: 'forbidden',
  [HttpStatus.NOT_FOUND]: 'not-found',
  [HttpStatus.CONFLICT]: 'conflict',
  [HttpStatus.PRECONDITION_FAILED]: 'precondition-failed',
  [HttpStatus.UNPROCESSABLE_ENTITY]: 'unprocessable-entity',
  [HttpStatus.TOO_MANY_REQUESTS]: 'too-many-requests',
  [HttpStatus.INTERNAL_SERVER_ERROR]: 'internal-server-error',
  [HttpStatus.BAD_GATEWAY]: 'bad-gateway',
  [HttpStatus.SERVICE_UNAVAILABLE]: 'service-unavailable',
  [HttpStatus.GATEWAY_TIMEOUT]: 'gateway-timeout',
  [HttpStatus.PAYMENT_REQUIRED]: 'payment-required',
  [HttpStatus.GONE]: 'gone',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'payload-too-large',
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE]: 'unsupported-media-type',
};

// Mensajes fijos para errores del parser: nunca se refleja el mensaje interno.
const CLIENT_ERROR_DETAILS: Record<number, string> = {
  [HttpStatus.BAD_REQUEST]: 'Malformed request body',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'Request body too large',
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE]: 'Unsupported content type',
};

function isClientHttpError(error: unknown): error is Error & { status: number } {
  const status = (error as { status?: unknown; expose?: unknown })?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && (error as { expose?: unknown }).expose === true;
}

@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger(ProblemDetailsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let detail = 'An unexpected internal error occurred';
    let invalidParams: Array<{ name: string; reason: string }> | undefined = undefined;
    let retryAfter: string | number | undefined = undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const res = exception.getResponse();
      if (typeof res === 'string') {
        detail = res;
      } else if (typeof res === 'object' && res !== null) {
        const resObj = res as Record<string, any>;
        if (resObj.retryAfter !== undefined) {
          retryAfter = resObj.retryAfter;
        }
        if (Array.isArray(resObj.message)) {
          detail = resObj.message.join('; ');
          invalidParams = resObj.message.map(msg => ({
            name: typeof msg === 'string' ? msg.split(' ')[0] : 'field',
            reason: msg,
          }));
        } else if (resObj.message) {
          detail = String(resObj.message);
        } else if (resObj.detail) {
          detail = String(resObj.detail);
        }
      }
    } else if (exception instanceof Error) {
      const dbCode = (exception as any)?.driverError?.code ?? (exception as any)?.code;
      if (dbCode === '23505') {
        status = HttpStatus.CONFLICT;
        detail = 'Resource already exists or conflicts with an existing record';
      } else if (dbCode === '23503') {
        status = HttpStatus.CONFLICT;
        detail = 'Operation conflicts with existing related records';
      } else if (isClientHttpError(exception)) {
        // Errores del parser HTTP (body-parser / http-errors): son del cliente, no un 500.
        status = exception.status;
        detail = CLIENT_ERROR_DETAILS[status] ?? 'The request could not be processed';
      } else {
        // Eje D: un error no controlado nunca debe reflejar el mensaje interno al cliente.
        detail = 'An unexpected internal error occurred';
      }
    }

    const title = STATUS_TITLES[status] || 'Error';
    const slug = STATUS_SLUGS[status] || 'error';

    const problemDetails: ProblemDetails = {
      type: `https://eventhub.com/errors/${slug}`,
      title,
      status,
      detail,
      instance: request.originalUrl || request.url,
      timestamp: new Date().toISOString(),
    };

    if (invalidParams && invalidParams.length > 0) {
      problemDetails.invalidParams = invalidParams;
    }

    // Mask sensitive parameters for security logs
    const sanitizedUrl = (request.originalUrl || request.url).replace(/(token|password|card)=[^&]+/gi, '$1=***');
    if (status >= 500) {
      const internal = exception instanceof Error ? exception.message : String(exception);
      this.logger.error(`[${status}] ${title} on ${sanitizedUrl}: ${internal}`);
    } else {
      this.logger.warn(`[${status}] ${title} on ${sanitizedUrl}: ${detail}`);
    }

    if (status === HttpStatus.SERVICE_UNAVAILABLE || status === HttpStatus.GATEWAY_TIMEOUT) {
      response.setHeader('Retry-After', String(retryAfter ?? 30));
    }

    response.setHeader('Content-Type', 'application/problem+json');
    response.status(status).json(problemDetails);
  }
}
