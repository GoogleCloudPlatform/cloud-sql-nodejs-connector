// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import * as net from 'node:net';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import * as grpc from '@grpc/grpc-js';
import {AuthClient, GoogleAuth} from 'google-auth-library';
import {v1beta4, protos} from '@google-cloud/sql';
import {CloudSQLConnectorError} from './errors';

// Each socket created by SqlDataClient.connect() first sends a single-use
// random token of this length. The local listener only proxies sockets that
// present a token it issued, so other local processes that find the port
// cannot open SQL Data streams or affect the connection state.
const AUTH_TOKEN_LENGTH = 32;
const DEFAULT_MAX_PENDING_AUTH_SOCKETS = 256;

const GRPC_STATUS_NAME_TO_CODE: Readonly<Record<string, number>> = {
  OK: grpc.status.OK,
  CANCELLED: grpc.status.CANCELLED,
  UNKNOWN: grpc.status.UNKNOWN,
  INVALID_ARGUMENT: grpc.status.INVALID_ARGUMENT,
  DEADLINE_EXCEEDED: grpc.status.DEADLINE_EXCEEDED,
  NOT_FOUND: grpc.status.NOT_FOUND,
  ALREADY_EXISTS: grpc.status.ALREADY_EXISTS,
  PERMISSION_DENIED: grpc.status.PERMISSION_DENIED,
  RESOURCE_EXHAUSTED: grpc.status.RESOURCE_EXHAUSTED,
  FAILED_PRECONDITION: grpc.status.FAILED_PRECONDITION,
  ABORTED: grpc.status.ABORTED,
  OUT_OF_RANGE: grpc.status.OUT_OF_RANGE,
  UNIMPLEMENTED: grpc.status.UNIMPLEMENTED,
  INTERNAL: grpc.status.INTERNAL,
  UNAVAILABLE: grpc.status.UNAVAILABLE,
  DATA_LOSS: grpc.status.DATA_LOSS,
  UNAUTHENTICATED: grpc.status.UNAUTHENTICATED,
};

function resolveGrpcStatusCode(rawCode: unknown): number | undefined {
  if (typeof rawCode === 'number') {
    return rawCode;
  }
  if (
    typeof rawCode === 'string' &&
    Object.prototype.hasOwnProperty.call(GRPC_STATUS_NAME_TO_CODE, rawCode)
  ) {
    return GRPC_STATUS_NAME_TO_CODE[rawCode];
  }
  return undefined;
}

export interface SqlDataConnectionHooks {
  onSuccess?: () => void;
  onInitialError?: (err: Error) => void;
  onFallbackError?: (err: Error) => void;
  onClose?: (cleanCallerClose?: boolean) => void;
}

export interface SqlDataClientOptions {
  instanceConnectionName: string;
  auth: GoogleAuth<AuthClient>;
  endpoint?: string;
  universeDomain?: string;
  streamTimeout?: number;
  keepAliveTimeMs?: number;
  keepAliveTimeoutMs?: number;
  channelCredentials?: grpc.ChannelCredentials;
  getDirectSocket?: () => Promise<net.Socket> | net.Socket;
  onUnsupported?: () => void;
  onResourceExhausted?: (err: Error) => void;
  onSuccess?: () => void;
  // How long an accepted local socket has to send its token. Defaults to 5s.
  authTimeoutMs?: number;
  // Maximum accepted sockets awaiting authentication at once. When reached,
  // the oldest pending socket is closed. Defaults to 256.
  maxPendingAuthSockets?: number;
}

export class SqlDataClient {
  private readonly instanceConnectionName: string;
  private readonly auth: GoogleAuth<AuthClient>;
  private readonly endpoint: string;
  private readonly universeDomain: string;
  private readonly streamTimeout: number;
  private readonly keepAliveTimeMs: number;
  private readonly keepAliveTimeoutMs: number;
  private readonly projectId: string;
  private readonly regionId: string;
  private readonly instanceId: string;
  private readonly channelCredentials?: grpc.ChannelCredentials;
  private readonly getDirectSocket?: () => Promise<net.Socket> | net.Socket;
  private readonly onUnsupported?: () => void;
  private readonly onResourceExhausted?: (err: Error) => void;
  private readonly onSuccess?: () => void;
  private readonly activeSockets = new Set<net.Socket>();
  private server?: net.Server;
  private client?: v1beta4.SqlDataServiceClient;
  private port?: number;
  private readonly authTokens = new Set<Buffer>();
  private readonly tokenHooks = new Map<Buffer, SqlDataConnectionHooks>();
  private readonly pendingAuthSockets = new Set<net.Socket>();
  private readonly authTimeoutMs: number;
  private readonly maxPendingAuthSockets: number;
  private closing = false;

  constructor(opts: SqlDataClientOptions) {
    this.instanceConnectionName = opts.instanceConnectionName;
    this.auth = opts.auth;
    // Same precedence as the Google API client libraries: the option, then
    // GOOGLE_CLOUD_UNIVERSE_DOMAIN, then googleapis.com.
    this.universeDomain =
      opts.universeDomain ||
      process.env.GOOGLE_CLOUD_UNIVERSE_DOMAIN ||
      'googleapis.com';
    this.endpoint = opts.endpoint || `sqladmin.${this.universeDomain}`;
    this.streamTimeout = opts.streamTimeout || 2 * 60 * 60 * 1000; // 2 hours
    this.keepAliveTimeMs = opts.keepAliveTimeMs ?? 30 * 1000; // 30 seconds
    this.keepAliveTimeoutMs = opts.keepAliveTimeoutMs ?? 10 * 1000; // 10 seconds
    this.channelCredentials = opts.channelCredentials;
    this.getDirectSocket = opts.getDirectSocket;
    this.onUnsupported = opts.onUnsupported;
    this.onResourceExhausted = opts.onResourceExhausted;
    this.onSuccess = opts.onSuccess;
    this.authTimeoutMs = opts.authTimeoutMs ?? 5 * 1000; // 5 seconds
    this.maxPendingAuthSockets =
      opts.maxPendingAuthSockets ?? DEFAULT_MAX_PENDING_AUTH_SOCKETS;

    const parts = this.instanceConnectionName.split(':');
    if (parts.length !== 3) {
      throw new CloudSQLConnectorError({
        message: `Invalid instance connection name: ${this.instanceConnectionName}`,
        code: 'EBADINSTANCECONNECTIONNAME',
      });
    }
    this.projectId = parts[0];
    this.regionId = parts[1];
    this.instanceId = parts[2];
  }

  private getClient(): v1beta4.SqlDataServiceClient {
    if (this.client) {
      return this.client;
    }

    let servicePath = this.endpoint.replace(/^https?:\/\//, '');
    let port = 443;
    if (servicePath.includes(':')) {
      const parts = servicePath.split(':');
      servicePath = parts[0];
      port = parseInt(parts[1], 10);
    }

    const clientOptions = {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      auth: this.auth as any,
      servicePath,
      sslCreds: this.channelCredentials,
      port,
      // google-gax checks that the credentials are from this universe domain.
      universeDomain: this.universeDomain,
      'grpc.keepalive_time_ms': this.keepAliveTimeMs,
      'grpc.keepalive_timeout_ms': this.keepAliveTimeoutMs,
      'grpc.keepalive_permit_without_calls': 1,
    };

    this.client = new v1beta4.SqlDataServiceClient(clientOptions);
    return this.client;
  }

  async start(): Promise<number> {
    if (this.port !== undefined) {
      return this.port;
    }
    this.closing = false;
    // Initialize the gRPC client first: google-gax checks the credentials'
    // universe domain here, and streamSqlData would turn a failure into an
    // unhandled rejection.
    try {
      await this.getClient().initialize();
    } catch (err) {
      this.client = undefined;
      throw err;
    }
    return new Promise((resolvePromise, rejectPromise) => {
      this.server = net.createServer(socket => this.authenticate(socket));

      this.server.on('error', err => {
        rejectPromise(err);
      });

      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server?.address() as net.AddressInfo;
        this.port = addr.port;
        resolvePromise(this.port);
      });
    });
  }

  // connect returns a socket connected to the local listener that first sends
  // a single-use token. The listener only proxies sockets created this way.
  // Throws ESQLDATANOTSTARTED if the listener has not been started or has been
  // closed.
  connect(hooks?: SqlDataConnectionHooks): net.Socket {
    if (this.port === undefined) {
      throw new CloudSQLConnectorError({
        message: 'SqlDataClient local listener is not running',
        code: 'ESQLDATANOTSTARTED',
      });
    }
    const socket = net.connect(this.port, '127.0.0.1');
    const token = randomBytes(AUTH_TOKEN_LENGTH);
    this.authTokens.add(token);
    if (hooks) {
      this.tokenHooks.set(token, hooks);
    }
    socket.once('close', () => {
      this.tokenHooks.delete(token);
      if (this.authTokens.delete(token) && this.authTokens.size === 0) {
        this.destroyPendingAuthSockets();
      }
    });
    socket.write(token);
    return socket;
  }

  // authenticate proxies an accepted socket only after it sends a token
  // issued by connect(). When no token is pending, accepted sockets are
  // closed immediately. Pending sockets are bounded by maxPendingAuthSockets
  // (evicting the oldest) and cleared once the last issued token is consumed
  // or discarded. Sockets that send an invalid token, or do not finish within
  // authTimeoutMs, are closed without opening a stream or calling callbacks.
  private authenticate(socket: net.Socket): void {
    // Node destroys the socket on error. Without a listener, an error from an
    // unauthenticated peer would be thrown as an unhandled 'error' event.
    socket.on('error', () => {});
    if (this.authTokens.size === 0) {
      socket.destroy();
      return;
    }
    if (this.pendingAuthSockets.size >= this.maxPendingAuthSockets) {
      const oldest = this.pendingAuthSockets.values().next().value;
      if (oldest) {
        this.pendingAuthSockets.delete(oldest);
        oldest.destroy();
      }
    }
    this.activeSockets.add(socket);
    this.pendingAuthSockets.add(socket);
    const timer = setTimeout(() => socket.destroy(), this.authTimeoutMs);
    socket.once('close', () => {
      clearTimeout(timer);
      this.pendingAuthSockets.delete(socket);
      this.activeSockets.delete(socket);
    });

    let received = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (received.length < AUTH_TOKEN_LENGTH) {
        return;
      }
      clearTimeout(timer);
      socket.pause();
      socket.removeListener('data', onData);
      this.pendingAuthSockets.delete(socket);
      const tokenMatch = this.consumeToken(
        received.subarray(0, AUTH_TOKEN_LENGTH)
      );
      if (!tokenMatch.matched) {
        socket.destroy();
        return;
      }
      if (this.authTokens.size === 0) {
        this.destroyPendingAuthSockets();
      }
      // Bytes after the token belong to the database protocol.
      if (received.length > AUTH_TOKEN_LENGTH) {
        socket.unshift(received.subarray(AUTH_TOKEN_LENGTH));
      }
      this.handleConnection(socket, tokenMatch.hooks).catch(err =>
        socket.destroy(err)
      );
      socket.resume();
    };
    socket.on('data', onData);
  }

  private destroyPendingAuthSockets(): void {
    for (const socket of this.pendingAuthSockets) {
      socket.destroy();
    }
    this.pendingAuthSockets.clear();
  }

  // consumeToken reports whether token was issued by connect() and not used
  // yet, and if so marks it as used.
  private consumeToken(token: Buffer): {
    matched: boolean;
    hooks?: SqlDataConnectionHooks;
  } {
    for (const issued of this.authTokens) {
      if (timingSafeEqual(issued, token)) {
        this.authTokens.delete(issued);
        const hooks = this.tokenHooks.get(issued);
        this.tokenHooks.delete(issued);
        return {matched: true, hooks};
      }
    }
    return {matched: false};
  }

  async close(): Promise<void> {
    this.closing = true;
    this.port = undefined;
    this.authTokens.clear();
    this.tokenHooks.clear();
    this.pendingAuthSockets.clear();
    for (const socket of this.activeSockets) {
      socket.destroy();
    }
    this.activeSockets.clear();

    if (this.client) {
      try {
        await this.client.close();
      } catch {
        // ignore
      }
      this.client = undefined;
    }
    if (this.server) {
      const server = this.server;
      this.server = undefined;
      return new Promise(resolvePromise => {
        server.close(() => {
          resolvePromise();
        });
      });
    }
  }

  private async handleConnection(
    socket: net.Socket,
    hooks?: SqlDataConnectionHooks
  ): Promise<void> {
    let isFallback = false;
    let isEstablished = false;
    let isClosed = false;
    let hadError = false;
    let clientEnded = false;
    const clientBuffer: Buffer[] = [];
    let directSocket: net.Socket | undefined;
    let closeNotified = false;
    const notifyClose = () => {
      if (closeNotified || isFallback) {
        return;
      }
      closeNotified = true;
      const cleanCallerClose = clientEnded && !hadError && !this.closing;
      hooks?.onClose?.(cleanCallerClose);
    };
    socket.once('close', notifyClose);

    const client = this.getClient();

    const instanceResource = `projects/${this.projectId}/instances/${this.instanceId}`;
    const locationResource = `locations/${this.regionId}`;

    const stream = client.streamSqlData({
      otherArgs: {
        headers: {
          'x-goog-request-params': `instance_id=${instanceResource}&location_id=${locationResource}`,
        },
        timeout: this.streamTimeout,
      },
    });

    const startSessionMsg = {
      startSession: {
        locationId: locationResource,
        instanceId: instanceResource,
      },
    };
    stream.write(startSessionMsg);

    stream.on(
      'data',
      (response: protos.google.cloud.sql.v1beta4.IStreamSqlDataResponse) => {
        if (isFallback || isClosed) {
          return;
        }
        if (response.terminateSession) {
          hadError = true;
          const status = response.terminateSession.status;
          const numericCode = resolveGrpcStatusCode(status?.code);
          const code = status ? status.code : 'UNKNOWN';
          const msg = status ? status.message : 'Session terminated by server';
          const termErr = Object.assign(
            new Error(
              `gRPC Stream terminated by server: Code ${code}, Message: ${msg}`
            ),
            numericCode !== undefined ? {code: numericCode} : {}
          );
          if (!isEstablished) {
            hooks?.onInitialError?.(termErr);
          }
          if (numericCode === grpc.status.RESOURCE_EXHAUSTED) {
            this.onResourceExhausted?.(termErr);
          }
          socket.destroy(termErr);
          return;
        }
        if (!isEstablished) {
          isEstablished = true;
          clientBuffer.length = 0;
          this.onSuccess?.();
          hooks?.onSuccess?.();
        }
        if (response.data && response.data.data) {
          const ok = socket.write(response.data.data);
          if (!ok) {
            stream.pause();
          }
        }
      }
    );

    socket.on('drain', () => {
      if (!isFallback && !isClosed) {
        stream.resume();
      }
    });

    stream.on('drain', () => {
      if (!isFallback && !isClosed) {
        socket.resume();
      }
    });

    stream.on('error', async (err: grpc.ServiceError) => {
      if (isFallback || isClosed) {
        return;
      }
      if (
        err.code === grpc.status.FAILED_PRECONDITION &&
        !isEstablished &&
        this.getDirectSocket
      ) {
        // FAILED_PRECONDITION: Instance does not support SQL_DATA.
        isFallback = true;
        hooks?.onFallbackError?.(err);
        socket.pause();
        try {
          stream.destroy();
        } catch {
          // ignore
        }
        try {
          directSocket = await this.getDirectSocket();
          this.onUnsupported?.();
          while (clientBuffer.length > 0) {
            const chunk = clientBuffer.shift();
            if (chunk) {
              directSocket.write(chunk);
            }
          }
          socket.pipe(directSocket);
          directSocket.pipe(socket);

          directSocket.on('error', directErr => {
            socket.destroy(directErr);
          });
          directSocket.on('close', () => {
            socket.end();
          });
          socket.resume();
        } catch (directErr) {
          socket.destroy(directErr as Error);
        }
        return;
      }
      hadError = true;
      if (!isEstablished) {
        hooks?.onInitialError?.(err);
      }
      if (err.code === grpc.status.RESOURCE_EXHAUSTED) {
        this.onResourceExhausted?.(err);
      }
      socket.destroy(err);
    });

    stream.on('end', () => {
      if (isFallback || isClosed) {
        return;
      }
      socket.end();
    });

    socket.on('data', chunk => {
      if (isFallback) {
        // Handled by pipe(directSocket)
        return;
      }
      if (!isEstablished) {
        clientBuffer.push(chunk);
      }
      const ok = stream.write({
        data: {
          firstByteOffset: 0,
          data: chunk,
        },
      });
      if (!ok) {
        socket.pause();
      }
    });

    socket.on('end', () => {
      isClosed = true;
      clientEnded = true;
      if (isFallback) {
        // Handled by pipe(directSocket)
        return;
      }
      const terminateSessionMsg = {
        terminateSession: {
          status: {
            code: 0,
            message: 'Client closed connection',
          },
        },
      };
      stream.write(terminateSessionMsg);
      stream.end();
    });

    socket.on('error', err => {
      isClosed = true;
      hadError = true;
      if (isFallback) {
        if (directSocket) {
          directSocket.destroy(err);
        }
      } else {
        if (!isEstablished) {
          hooks?.onInitialError?.(err);
        }
        stream.destroy(err);
      }
    });
  }
}
