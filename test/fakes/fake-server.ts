import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';

export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: unknown;
}

export interface FakeResponse {
  status?: number;
  body?: unknown;
  headers?: Record<string, string | string[]>;
}

export class FakeServer {
  readonly requests: FakeRequest[] = [];
  readonly #answer: (request: FakeRequest) => FakeResponse;
  #server: Server | undefined;
  url = '';

  constructor(answer: (request: FakeRequest) => FakeResponse) {
    this.#answer = answer;
  }

  async start(): Promise<void> {
    this.#server = createServer(async (incoming, outgoing) => {
      const url = new URL(incoming.url ?? '/', 'http://localhost');
      const text = (await buffer(incoming)).toString('utf8');
      const request: FakeRequest = {
        method: incoming.method ?? '',
        path: decodeURIComponent(url.pathname),
        query: url.searchParams,
        headers: incoming.headers,
        body: text ? JSON.parse(text) : undefined,
      };
      this.requests.push(request);
      const { status, body, headers } = this.#answer(request);
      outgoing.writeHead(status ?? (body === undefined ? 204 : 200), { 'Content-Type': 'application/json', ...headers });
      outgoing.end(body === undefined ? '' : JSON.stringify(body));
    });
    await new Promise<void>((resolve) => this.#server?.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  stop(): void {
    this.#server?.closeAllConnections();
    this.#server?.close();
  }

  count(method: string, path: string | RegExp): number {
    return this.requests.filter((request) => request.method === method && (typeof path === 'string' ? request.path === path : path.test(request.path))).length;
  }
}
