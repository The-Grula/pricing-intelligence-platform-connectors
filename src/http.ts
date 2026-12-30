import { ConnectorError, ExitCode } from './errors.ts';
import type { Runtime } from './runtime.ts';

const maxAttempts = 4;
const maxRetryDelaySeconds = 60;
const timeoutMilliseconds = 180_000;
const temporaryStatuses = [409, 429, 502, 503, 504];

export interface HttpRequest {
  method: string;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
  canRepeat: boolean;
}

export interface HttpResponse {
  status: number;
  headers: Headers;
  text: string;
}

export interface HttpOptions {
  name: string;
  baseUrl: string;
  runtime: Runtime;
  describeError: (text: string) => string | undefined;
}

export class HttpError extends ConnectorError {
  readonly status: number;
  readonly reason: string;

  constructor(name: string, status: number, reason: string) {
    super(
      temporaryStatuses.includes(status) ? ExitCode.Unavailable : ExitCode.Unexpected,
      `${name} answered ${status}: ${reason}`,
    );
    this.status = status;
    this.reason = reason;
  }
}

function describeNetworkError(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const { code, name, message }: NodeJS.ErrnoException = cause instanceof Error ? cause : new Error('unknown reason');
  return code ?? (name === 'Error' ? message : name);
}

export class HttpClient {
  readonly #options: HttpOptions;

  constructor(options: HttpOptions) {
    this.#options = options;
  }

  async send(request: HttpRequest): Promise<HttpResponse> {
    const { name, baseUrl, runtime, describeError } = this.#options;

    for (let attempt = 1; ; attempt++) {
      const isLastAttempt = attempt === maxAttempts;
      let delaySeconds = 2 ** attempt / 2;
      let response: HttpResponse;

      try {
        response = await this.#fetch(request);
      } catch (error) {
        if (request.canRepeat && !isLastAttempt) {
          await runtime.sleep(delaySeconds * 1000);
          continue;
        }

        throw new ConnectorError(ExitCode.Unavailable, `${name} at ${baseUrl} can't be reached (${describeNetworkError(error)}).`);
      }

      if (response.status >= 200 && response.status < 300) return response;

      const retryAfter = Number(response.headers.get('retry-after') ?? Number.NaN);
      delaySeconds = Number.isFinite(retryAfter) ? retryAfter : delaySeconds;
      const isTemporary = response.status === 429 || (request.canRepeat && temporaryStatuses.includes(response.status));

      if (!isTemporary || isLastAttempt || delaySeconds > maxRetryDelaySeconds) {
        throw new HttpError(name, response.status, describeError(response.text) ?? 'no reason given');
      }

      await runtime.sleep(delaySeconds * 1000);
    }
  }

  async #fetch({ method, path, query, headers, body }: HttpRequest): Promise<HttpResponse> {
    const url = new URL(this.#options.baseUrl.replace(/\/$/, '') + path);

    for (const [name, value] of Object.entries(query ?? {})) {
      url.searchParams.set(name, value);
    }

    const isText = typeof body === 'string';
    const response = await fetch(url, {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMilliseconds),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'grula-erp-connector',
        ...(body !== undefined && !isText && { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(body !== undefined && { body: isText ? body : JSON.stringify(body) }),
    });

    return { status: response.status, headers: response.headers, text: await response.text() };
  }
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
