import { Stream, Readable, pipeline } from 'node:stream';
import * as https from 'node:https';
import * as http from 'node:http';
import * as url from 'node:url';

import { extractBody } from './body';
import { createContentDecoders } from './encoding';
import {
  URL,
  Request,
  RequestInit,
  Response,
  HeadersInit,
  Headers,
} from './webstd';
import { getHttpsAgent, getHttpAgent } from './agent';

/** Maximum allowed redirects (matching Chromium's limit) */
const MAX_REDIRECTS = 20;

const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_RESPONSE_TIMEOUT = 300_000;

const parseURL = (input: string, base?: string | URL): URL | null => {
  try {
    return new URL(input, base);
  } catch {
    return null;
  }
};

const isHeaders = (x: unknown): x is Headers =>
  x != null &&
  typeof x === 'object' &&
  (('append' in x && typeof x.append === 'function') || x instanceof Headers);

/** Convert Node.js raw headers array to Headers */
const headersOfRawHeaders = (rawHeaders: readonly string[]): Headers => {
  const headers = new Headers();
  for (let i = 0; i < rawHeaders.length; i += 2)
    headers.append(rawHeaders[i], rawHeaders[i + 1]);
  return headers;
};

type HeadersDict = Record<string, string | readonly string[]>;

/** Assign Headers to a Node.js OutgoingMessage (request) */
const assignOutgoingMessageHeaders = (
  outgoing: http.OutgoingMessage,
  headers: HeadersInit
): HeadersDict => {
  // Preassemble array headers, mostly only for Set-Cookie
  // We're avoiding `getSetCookie` since support is unclear in Node 18
  let collection: HeadersDict;
  if (!Array.isArray(headers) && !isHeaders(headers)) {
    collection = headers;
  } else {
    collection = Object.create(null);
    const canonicalNames = new Map();
    for (const [name, value] of headers) {
      const lowerKey = name.toLowerCase();
      let key = canonicalNames.get(lowerKey) ?? name;
      if (!canonicalNames.has(lowerKey)) canonicalNames.set(lowerKey, name);
      if (Array.isArray(collection[key])) {
        collection[key].push(value);
      } else if (collection[key] != undefined) {
        collection[key] = [collection[key] as string, value];
      } else {
        collection[key] = value;
      }
    }
  }
  // We don't use `setHeaders` due to a Bun bug (Fix: https://github.com/oven-sh/bun/pull/27050)
  for (const key in collection) {
    outgoing.setHeader(key, collection[key]);
  }
  return collection;
};

const stripRedirectHeaders = (headers: HeadersDict | undefined) => {
  if (headers) {
    for (const key in headers) {
      switch (key.toLowerCase()) {
        case 'content-length':
        case 'content-type':
          delete headers[key];
      }
    }
  }
};

/** Normalize methods and disallow special methods */
const toRedirectOption = (
  redirect: string | undefined
): 'follow' | 'manual' | 'error' => {
  switch (redirect) {
    case 'follow':
    case 'manual':
    case 'error':
      return redirect;
    case undefined:
      return 'follow';
    default:
      throw new TypeError(
        `Request constructor: ${redirect} is not an accepted type. Expected one of follow, manual, error.`
      );
  }
};

/** Normalize methods and disallow special methods */
const methodToHttpOption = (method: string | undefined): string => {
  const normalized = method?.toUpperCase();
  switch (normalized) {
    case 'CONNECT':
    case 'TRACE':
    case 'TRACK':
      throw new TypeError(
        `Failed to construct 'Request': '${method}' HTTP method is unsupported.`
      );
    case 'DELETE':
    case 'GET':
    case 'HEAD':
    case 'OPTIONS':
    case 'POST':
    case 'PUT':
      return normalized;
    default:
      return method ?? 'GET';
  }
};

/** Convert URL to Node.js HTTP request options and disallow unsupported protocols */
const urlToHttpOptions = (input: URL) => {
  const _url = new URL(input);
  switch (_url.protocol) {
    // TODO: 'file:' and 'data:' support
    case 'http:':
    case 'https:':
      return url.urlToHttpOptions(_url);
    default:
      throw new TypeError(`URL scheme "${_url.protocol}" is not supported.`);
  }
};

/** Returns if `input` is a Request object */
const isRequest = (input: any): input is Request =>
  input != null && typeof input === 'object' && 'body' in input;

/** Returns if status `code` is a redirect code */
const isRedirectCode = (
  code: number | undefined
): code is 301 | 302 | 303 | 307 | 308 =>
  code === 301 || code === 302 || code === 303 || code === 307 || code === 308;

function createResponse(
  body: ConstructorParameters<typeof Response>[0] | null,
  init: ResponseInit,
  params: {
    url: string;
    redirected: boolean;
    type: 'basic' | 'cors' | 'default' | 'error' | 'opaque' | 'opaqueredirect';
  }
) {
  const response = new Response(body, init);
  Object.defineProperty(response, 'url', { value: params.url });
  if (params.type !== 'default')
    Object.defineProperty(response, 'type', { value: params.type });
  if (params.redirected)
    Object.defineProperty(response, 'redirected', { value: params.redirected });
  return response;
}

function createBodyStream(
  incoming: http.IncomingMessage,
  body: Readable
): ReadableStream<Uint8Array> {
  const iterator = body[Symbol.asyncIterator]();
  let started = false;
  incoming.once('end', () => incoming.socket?.unref());
  return new ReadableStream({
    type: 'bytes',
    async pull(controller) {
      if (!started) {
        started = true;
        if (!incoming.readableEnded) incoming.socket?.ref();
      }
      const { value, done } = await iterator.next();
      if (done) {
        controller.close();
        (controller.byobRequest as any)?.respond(0);
      } else {
        controller.enqueue(new Uint8Array(value));
      }
    },
    async cancel() {
      body.destroy();
      await iterator.return?.();
    },
  });
}

async function _fetch(
  input: string | URL | Request,
  init?: RequestInit
): Promise<Response> {
  const initFromRequest = isRequest(input);
  const initUrl = initFromRequest ? input.url : input;
  const initBody = init?.body ?? (initFromRequest ? input.body : null);
  const signal = init?.signal ?? (initFromRequest ? input.signal : undefined);
  const redirect = toRedirectOption(
    init?.redirect ?? (initFromRequest ? input.redirect : undefined)
  );

  const method = methodToHttpOption(
    init?.method ?? (initFromRequest ? input.method : undefined)
  );
  if ((method === 'GET' || method === 'HEAD') && initBody != null) {
    throw new TypeError('Request with GET/HEAD method cannot have body.');
  }

  let requestUrl = new URL(initUrl);
  let requestBody = extractBody(initBody);
  let redirects = 0;

  let requestHeaders =
    init?.headers ?? (initFromRequest ? input.headers : undefined);

  const requestOptions = {
    ...urlToHttpOptions(requestUrl),
    timeout: init?.connectTimeout ?? DEFAULT_TIMEOUT,
    method,
    signal,
  } satisfies http.RequestOptions;

  function _call(
    resolve: (response: Response | Promise<Response>) => void,
    reject: (reason?: any) => void
  ) {
    requestOptions.agent =
      requestOptions.protocol === 'https:'
        ? getHttpsAgent(requestOptions)
        : getHttpAgent(requestOptions);
    const method = requestOptions.method;
    const protocol = requestOptions.protocol === 'https:' ? https : http;
    const outgoing = protocol.request(requestOptions);

    let incoming: http.IncomingMessage | undefined;

    const destroy = (reason?: any) => {
      if (reason) {
        outgoing?.destroy(signal?.aborted ? signal.reason : reason);
        incoming?.destroy(signal?.aborted ? signal.reason : reason);
        reject(signal?.aborted ? signal.reason : reason);
      }
      signal?.removeEventListener('abort', destroy);
    };

    signal?.addEventListener('abort', destroy);

    outgoing.on('timeout', () => {
      if (!incoming) {
        const error = new Error('Request timed out') as NodeJS.ErrnoException;
        error.code = 'ETIMEDOUT';
        destroy(error);
      }
    });

    outgoing.once('socket', socket => {
      socket.ref();
      if (init?.connectTimeout == null) {
        const onConnected = () => {
          if (!outgoing.destroyed) {
            outgoing.setTimeout(DEFAULT_RESPONSE_TIMEOUT);
          }
        };
        if (
          outgoing.reusedSocket ||
          (requestOptions.protocol === 'http:' && !socket.connecting)
        ) {
          onConnected();
        } else {
          socket.once(
            requestOptions.protocol === 'https:' ? 'secureConnect' : 'connect',
            onConnected
          );
        }
      }
    });

    outgoing.on('response', _incoming => {
      if (signal?.aborted) {
        return;
      }

      incoming = _incoming;
      incoming.setTimeout(0); // Forcefully disable timeout
      incoming.socket?.unref();
      incoming.on('error', destroy);

      const responseInit = {
        status: incoming.statusCode,
        statusText: incoming.statusMessage,
        headers: headersOfRawHeaders(incoming.rawHeaders),
      } satisfies ResponseInit;

      if (isRedirectCode(responseInit.status)) {
        const location = responseInit.headers.get('Location');
        const locationURL =
          location != null ? parseURL(location, requestUrl) : null;
        if (redirect === 'error') {
          reject(
            new Error(
              'URI requested responds with a redirect, redirect mode is set to error'
            )
          );
          return;
        } else if (redirect === 'manual' && location) {
          responseInit.headers.set('Location', locationURL?.href ?? location);
        } else if (redirect === 'follow') {
          if (locationURL === null) {
            reject(
              new Error('URI requested responds with an invalid redirect URL')
            );
            return;
          } else if (++redirects > MAX_REDIRECTS) {
            reject(new Error(`maximum redirect reached at: ${requestUrl}`));
            return;
          } else if (
            locationURL.protocol !== 'http:' &&
            locationURL.protocol !== 'https:'
          ) {
            // TODO: do we need a special Error instance here?
            reject(new Error('URL scheme must be a HTTP(S) scheme'));
            return;
          }

          if (
            (responseInit.status === 303 &&
              method !== 'GET' &&
              method !== 'HEAD') ||
            ((responseInit.status === 301 || responseInit.status === 302) &&
              method === 'POST')
          ) {
            requestBody = extractBody(null);
            requestOptions.method = 'GET';
            stripRedirectHeaders(requestHeaders as HeadersDict);
          } else if (
            requestBody.body != null &&
            requestBody.contentLength == null
          ) {
            reject(new Error('Cannot follow redirect with a streamed body'));
            return;
          } else {
            requestBody = extractBody(initBody);
          }

          Object.assign(
            requestOptions,
            urlToHttpOptions((requestUrl = locationURL))
          );
          return _call(resolve, reject);
        }
      }

      let body: ReadableStream<Uint8Array> | null = null;
      if (
        method !== 'HEAD' &&
        responseInit.status !== 204 &&
        responseInit.status !== 304
      ) {
        const encoding = responseInit.headers
          .get('Content-Encoding')
          ?.toLowerCase();
        const decoders =
          encoding == null ? [] : createContentDecoders(encoding);
        if (encoding != null) {
          responseInit.headers.set('Content-Encoding', encoding);
        }
        if (decoders.length) {
          pipeline([incoming, ...decoders], destroy);
        } else if (
          responseInit.headers.get('Content-Length') === '0' &&
          !responseInit.headers.has('Transfer-Encoding')
        ) {
          incoming.resume();
        }
        body = createBodyStream(
          incoming,
          decoders[decoders.length - 1] ?? incoming
        );
      }

      resolve(
        createResponse(body, responseInit, {
          type: 'default',
          url: requestUrl.toString(),
          redirected: redirects > 0,
        })
      );
    });

    outgoing.on('error', destroy);

    if (requestHeaders) {
      requestHeaders = assignOutgoingMessageHeaders(outgoing, requestHeaders);
    }

    if (!outgoing.hasHeader('Accept')) {
      outgoing.setHeader('Accept', '*/*');
    }
    if (!outgoing.hasHeader('Content-Type') && requestBody.contentType) {
      outgoing.setHeader('Content-Type', requestBody.contentType);
    }

    if (
      requestBody.body == null &&
      (method === 'POST' || method === 'PUT' || method === 'PATCH')
    ) {
      outgoing.setHeader('Content-Length', '0');
    } else if (requestBody.body != null && requestBody.contentLength != null) {
      outgoing.setHeader('Content-Length', `${requestBody.contentLength}`);
    } else if (
      requestBody.body != null &&
      !outgoing.hasHeader('Content-Length') &&
      !outgoing.hasHeader('Transfer-Encoding')
    ) {
      outgoing.setHeader('Transfer-Encoding', 'chunked');
    }

    if (requestBody.body == null) {
      outgoing.end();
    } else if (requestBody.body instanceof Uint8Array) {
      outgoing.write(requestBody.body);
      outgoing.end();
    } else {
      const body =
        requestBody.body instanceof Stream
          ? requestBody.body
          : Readable.fromWeb(requestBody.body);
      pipeline(body, outgoing, destroy);
    }
  }

  return await new Promise(_call);
}

export { _fetch as fetch };
