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

import t from 'tap';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import crypto from 'node:crypto';
import {once} from 'node:events';
import * as net from 'node:net';
import {resolve} from 'node:path';
import {SqlDataClient} from '../src/sql-data-client';
import {AuthClient} from 'google-auth-library';

const protoPath = resolve(
  __dirname,
  '../node_modules/@google-cloud/sql/build/protos/google/cloud/sql/v1beta4/cloud_sql_data.proto'
);
const packageDefinition = protoLoader.loadSync(protoPath, {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
  includeDirs: [
    resolve(__dirname, '../node_modules/@google-cloud/sql/build/protos'),
    resolve(__dirname, '../node_modules/google-gax/build/protos'),
  ],
});
const protoDescriptor = grpc.loadPackageDefinition(packageDefinition);
const googleProto = protoDescriptor.google as grpc.GrpcObject;
const cloudProto = googleProto.cloud as grpc.GrpcObject;
const sqlProto = cloudProto.sql as grpc.GrpcObject;
const v1beta4 = sqlProto.v1beta4 as grpc.GrpcObject;
interface StreamSqlDataRequest {
  start_session?: {
    location_id: string;
    instance_id: string;
    session_id?: string;
  };
  data?: {
    first_byte_offset: number;
    data: Buffer;
  };
}

// Prevent grpc-js from routing localhost test connections through corporate proxies
process.env.NO_PROXY = '127.0.0.1,localhost,::1';
process.env.no_proxy = '127.0.0.1,localhost,::1';

const SqlDataServiceClientClass =
  v1beta4.SqlDataService as grpc.ServiceClientConstructor;

const mockAuth = {
  getRequestHeaders: async () => ({
    authorization: 'Bearer fake-token',
  }),
  getUniverseDomain: async () => 'googleapis.com',
} as unknown as AuthClient;

// Helper to start fake gRPC server
function startFakeServer(
  handler: (
    call: grpc.ServerDuplexStream<StreamSqlDataRequest, unknown>
  ) => void
): Promise<{server: grpc.Server; port: number}> {
  const server = new grpc.Server();
  server.addService(SqlDataServiceClientClass.service, {
    StreamSqlData: handler,
  });
  return new Promise((res, rej) => {
    server.bindAsync(
      '127.0.0.1:0',
      grpc.ServerCredentials.createInsecure(),
      (err, port) => {
        if (err) {
          rej(err);
        } else {
          res({server, port});
        }
      }
    );
  });
}

// Resolves to true if the socket closes within timeoutMs.
function waitForClose(socket: net.Socket, timeoutMs: number): Promise<boolean> {
  return new Promise(res => {
    const timer = setTimeout(() => res(false), timeoutMs);
    socket.once('close', () => {
      clearTimeout(timer);
      res(true);
    });
  });
}

t.test('SqlDataClient socket tunnel', async t => {
  t.test('should transfer data bidirectionally', async t => {
    let serverReceivedStartSession = false;
    let serverReceivedClientData = false;
    let serverReceivedEnd = false;
    let clientReceivedServerData = false;

    let resolveServerEnded: () => void;
    const serverEnded = new Promise<void>(res => {
      resolveServerEnded = res;
    });

    const testClientData = Buffer.from('client hello');
    const testServerData = Buffer.from('server hello');

    const {server, port} = await startFakeServer(call => {
      call.on('data', request => {
        if (request.start_session) {
          serverReceivedStartSession = true;
          // Send SessionMetadata as handshake response
          call.write({
            session_metadata: {
              supported_features: ['SQL_DATA_FEATURE_UNSPECIFIED'],
            },
          });
        } else if (request.data) {
          const dataBuf = request.data.data;
          if (dataBuf.equals(testClientData)) {
            serverReceivedClientData = true;
            // Respond back with server data
            call.write({
              data: {
                first_byte_offset: 0,
                data: testServerData,
              },
            });
          }
        }
      });
      call.on('end', () => {
        serverReceivedEnd = true;
        call.end();
        resolveServerEnded();
      });
    });

    t.teardown(() => {
      server.forceShutdown();
    });

    const client = new SqlDataClient({
      instanceConnectionName: 'proj:reg:inst',
      auth: mockAuth,
      endpoint: `127.0.0.1:${port}`,
      channelCredentials: grpc.credentials.createInsecure(),
    });

    const localPort = await client.start();
    t.ok(localPort > 0, 'should start local server and return a port');

    // Create a local socket connection
    const socket = client.connect();

    await new Promise<void>((resolve, reject) => {
      socket.on('connect', () => {
        socket.write(testClientData);
      });

      socket.on('data', data => {
        if (data.equals(testServerData)) {
          clientReceivedServerData = true;
          socket.end(); // close socket
        }
      });

      socket.on('end', () => {
        resolve();
      });

      socket.on('error', err => {
        reject(err);
      });
    });

    await client.close();
    await serverEnded; // Wait for the gRPC stream on server to finish

    // Verify all assertions
    t.ok(
      serverReceivedStartSession,
      'server should have received start_session'
    );
    t.ok(serverReceivedClientData, 'server should have received client data');
    t.ok(clientReceivedServerData, 'client should have received server data');
    t.ok(serverReceivedEnd, 'server should have received end stream signal');
  });

  for (const code of [
    grpc.status.RESOURCE_EXHAUSTED,
    grpc.status.FAILED_PRECONDITION,
  ]) {
    t.test(
      `should not open a stream for a local socket without a token (${grpc.status[code]})`,
      async t => {
        let streams = 0;
        const {server, port} = await startFakeServer(call => {
          streams++;
          call.on('data', request => {
            if (request.start_session) {
              call.emit('error', {code, details: 'error'});
            }
          });
        });
        t.teardown(() => {
          server.forceShutdown();
        });

        const callbacks: string[] = [];
        const client = new SqlDataClient({
          instanceConnectionName: 'proj:reg:inst',
          auth: mockAuth,
          endpoint: `127.0.0.1:${port}`,
          channelCredentials: grpc.credentials.createInsecure(),
          getDirectSocket: () => {
            callbacks.push('getDirectSocket');
            return new net.Socket();
          },
          onUnsupported: () => callbacks.push('onUnsupported'),
          onResourceExhausted: () => callbacks.push('onResourceExhausted'),
          onSuccess: () => callbacks.push('onSuccess'),
        });
        const localPort = await client.start();
        t.teardown(async () => {
          await client.close();
        });

        // Another local process that found the port connects and sends data.
        const foreign = net.connect({port: localPort, host: '127.0.0.1'});
        foreign.on('error', () => {});
        foreign.write(Buffer.alloc(64, 'x'));

        t.ok(await waitForClose(foreign, 2000), 'should close the socket');
        t.equal(streams, 0, 'should not open a SQL Data stream');
        t.same(callbacks, [], 'should not call any callback');
      }
    );
  }

  t.test(
    'should close a local socket immediately when no token is pending',
    async t => {
      let streams = 0;
      const {server, port} = await startFakeServer(() => {
        streams++;
      });
      t.teardown(() => {
        server.forceShutdown();
      });

      const client = new SqlDataClient({
        instanceConnectionName: 'proj:reg:inst',
        auth: mockAuth,
        endpoint: `127.0.0.1:${port}`,
        channelCredentials: grpc.credentials.createInsecure(),
        authTimeoutMs: 10 * 1000,
      });
      const localPort = await client.start();
      t.teardown(async () => {
        await client.close();
      });

      const foreign = net.connect({port: localPort, host: '127.0.0.1'});
      foreign.on('error', () => {});

      t.ok(
        await waitForClose(foreign, 1000),
        'should close idle foreign socket well before authTimeoutMs'
      );
      t.equal(streams, 0, 'should not open a SQL Data stream');
    }
  );

  t.test(
    'should close a pending socket that does not send a token in time',
    async t => {
      let streams = 0;
      const {server, port} = await startFakeServer(() => {
        streams++;
      });
      t.teardown(() => {
        server.forceShutdown();
      });

      const client = new SqlDataClient({
        instanceConnectionName: 'proj:reg:inst',
        auth: mockAuth,
        endpoint: `127.0.0.1:${port}`,
        channelCredentials: grpc.credentials.createInsecure(),
        authTimeoutMs: 100,
      });
      const localPort = await client.start();
      t.teardown(async () => {
        await client.close();
      });

      // Seed an active token so the socket enters the auth window.
      client['authTokens'].add(Buffer.alloc(32, 1));

      // Send part of a token, then nothing.
      const foreign = net.connect({port: localPort, host: '127.0.0.1'});
      foreign.on('error', () => {});
      foreign.write(Buffer.alloc(16));

      t.ok(await waitForClose(foreign, 2000), 'should close the socket');
      t.equal(streams, 0, 'should not open a SQL Data stream');
    }
  );

  t.test(
    'should bound pending unauthenticated sockets and clear them once auth finishes',
    async t => {
      let streams = 0;
      const {server, port} = await startFakeServer(call => {
        streams++;
        call.on('data', request => {
          if (request.data) {
            call.write({data: {first_byte_offset: 0, data: request.data.data}});
          }
        });
      });
      t.teardown(() => {
        server.forceShutdown();
      });

      const client = new SqlDataClient({
        instanceConnectionName: 'proj:reg:inst',
        auth: mockAuth,
        endpoint: `127.0.0.1:${port}`,
        channelCredentials: grpc.credentials.createInsecure(),
        authTimeoutMs: 10 * 1000,
        maxPendingAuthSockets: 2,
      });
      const localPort = await client.start();
      t.teardown(async () => {
        await client.close();
      });

      const pendingToken = Buffer.alloc(32, 2);
      client['authTokens'].add(pendingToken);

      const connectSilent = async () => {
        const accepted = once(client['server'], 'connection');
        const s = net.connect({port: localPort, host: '127.0.0.1'});
        s.on('error', () => {});
        await accepted;
        return s;
      };

      // Wrong 32-byte token during an active window is rejected without
      // consuming the pending token or opening a stream.
      const wrong = net.connect({port: localPort, host: '127.0.0.1'});
      wrong.on('error', () => {});
      wrong.write(Buffer.alloc(32, 9));
      t.ok(
        await waitForClose(wrong, 1000),
        'should reject wrong 32-byte token while a token is pending'
      );
      t.equal(streams, 0, 'should not open a SQL Data stream');

      const first = await connectSilent();
      const second = await connectSilent();
      const firstClosed = waitForClose(first, 1000);
      const third = await connectSilent();

      t.ok(await firstClosed, 'should evict oldest pending socket at cap');
      t.equal(
        client['pendingAuthSockets'].size,
        2,
        'pendingAuthSockets should not exceed maxPendingAuthSockets'
      );

      // Remove the dummy token and perform a real connect(); once its token
      // is consumed and authTokens becomes empty, remaining pending sockets
      // are closed immediately.
      const secondClosed = waitForClose(second, 1000);
      const thirdClosed = waitForClose(third, 1000);
      const legit = client.connect();
      client['authTokens'].delete(pendingToken);
      legit.write('ok');
      const [reply] = await once(legit, 'data');
      t.same(reply, Buffer.from('ok'), 'legitimate socket should succeed');
      t.ok(
        await secondClosed,
        'should close pending socket once last token is consumed'
      );
      t.ok(
        await thirdClosed,
        'should close remaining pending socket once last token is consumed'
      );
      t.equal(
        client['pendingAuthSockets'].size,
        0,
        'pendingAuthSockets should be empty after auth finishes'
      );
      t.equal(streams, 1, 'should open exactly one stream');
      legit.destroy();
    }
  );

  t.test(
    'should throw ESQLDATANOTSTARTED when connect is called before start or after close',
    async t => {
      const client = new SqlDataClient({
        instanceConnectionName: 'proj:reg:inst',
        auth: mockAuth,
        endpoint: '127.0.0.1:1',
        channelCredentials: grpc.credentials.createInsecure(),
      });

      t.throws(
        () => client.connect(),
        {name: 'CloudSQLConnectorError', code: 'ESQLDATANOTSTARTED'},
        'should throw before start()'
      );
      t.equal(
        client['authTokens'].size,
        0,
        'should not leave an auth token when connect() throws'
      );

      await client.start();
      client['authTokens'].add(Buffer.alloc(32, 3));
      await client.close();

      t.equal(client['port'], undefined, 'close() should clear port');
      t.equal(client['server'], undefined, 'close() should clear server');
      t.equal(
        client['authTokens'].size,
        0,
        'close() should clear issued auth tokens'
      );
      t.throws(
        () => client.connect(),
        {name: 'CloudSQLConnectorError', code: 'ESQLDATANOTSTARTED'},
        'should throw after close()'
      );
    }
  );

  t.test('should accept each token only once', async t => {
    let streams = 0;
    const {server, port} = await startFakeServer(call => {
      streams++;
      call.on('data', request => {
        if (request.data) {
          call.write({data: {first_byte_offset: 0, data: request.data.data}});
        }
      });
    });
    t.teardown(() => {
      server.forceShutdown();
    });

    const client = new SqlDataClient({
      instanceConnectionName: 'proj:reg:inst',
      auth: mockAuth,
      endpoint: `127.0.0.1:${port}`,
      channelCredentials: grpc.credentials.createInsecure(),
    });
    const localPort = await client.start();
    t.teardown(async () => {
      await client.close();
    });

    const issued = t.capture(crypto, 'randomBytes', crypto.randomBytes);
    const socket = client.connect();
    const token = issued()[0].returned as Buffer;
    socket.write('hello');
    await once(socket, 'data');
    t.equal(streams, 1, 'should open a stream for the issued token');

    // Keep an unrelated token pending so replay exercises token matching, not
    // just the idle fast-reject path.
    const otherToken = Buffer.alloc(32, 5);
    if (otherToken.equals(token)) {
      otherToken[0] ^= 1;
    }
    client['authTokens'].add(otherToken);

    const replay = net.connect({port: localPort, host: '127.0.0.1'});
    replay.on('error', () => {});
    replay.write(Buffer.concat([token, Buffer.from('hello')]));

    t.ok(await waitForClose(replay, 2000), 'should close the replaying socket');
    t.equal(streams, 1, 'should not open a stream for a used token');
    socket.destroy();
  });

  t.test(
    'should strip the token and keep data written before the socket connects',
    async t => {
      const testClientData = Buffer.from('client hello');
      const testServerData = Buffer.from('server hello');
      let received = Buffer.alloc(0);
      const {server, port} = await startFakeServer(call => {
        call.on('data', request => {
          if (request.data) {
            received = Buffer.concat([received, request.data.data]);
            if (received.length >= testClientData.length) {
              call.write({data: {first_byte_offset: 0, data: testServerData}});
            }
          }
        });
      });
      t.teardown(() => {
        server.forceShutdown();
      });

      const client = new SqlDataClient({
        instanceConnectionName: 'proj:reg:inst',
        auth: mockAuth,
        endpoint: `127.0.0.1:${port}`,
        channelCredentials: grpc.credentials.createInsecure(),
      });
      await client.start();
      t.teardown(async () => {
        await client.close();
      });

      // Drivers can write as soon as they get the socket.
      const socket = client.connect();
      socket.write(testClientData);
      const [reply] = await once(socket, 'data');

      t.same(received, testClientData, 'server should only get driver data');
      t.same(reply, testServerData, 'client should get server data');
      socket.destroy();
    }
  );

  t.test('close should destroy sockets that have not sent a token', async t => {
    const {server, port} = await startFakeServer(() => {});
    t.teardown(() => {
      server.forceShutdown();
    });

    const client = new SqlDataClient({
      instanceConnectionName: 'proj:reg:inst',
      auth: mockAuth,
      endpoint: `127.0.0.1:${port}`,
      channelCredentials: grpc.credentials.createInsecure(),
    });
    const localPort = await client.start();

    // Seed an active token so the socket stays pending until close().
    client['authTokens'].add(Buffer.alloc(32, 4));
    const accepted = once(client['server'], 'connection');
    const foreign = net.connect({port: localPort, host: '127.0.0.1'});
    foreign.on('error', () => {});
    await accepted;
    t.equal(
      client['pendingAuthSockets'].size,
      1,
      'socket should be held pending before close()'
    );

    const closed = client.close();
    t.ok(await waitForClose(foreign, 1000), 'should close the socket');
    await closed;
    t.equal(
      client['pendingAuthSockets'].size,
      0,
      'pendingAuthSockets should be empty after close()'
    );
  });

  t.test(
    'should fallback to async direct socket when server returns FAILED_PRECONDITION (9)',
    async t => {
      let unsupportedCalled = false;
      const testClientData = Buffer.from('client hello');
      const testDirectResponse = Buffer.from('direct response');

      // Start a mock direct backend server
      const directServer = net.createServer(directConn => {
        directConn.on('data', data => {
          if (data.equals(testClientData)) {
            directConn.write(testDirectResponse);
          }
        });
      });
      const directPort = await new Promise<number>(res => {
        directServer.listen(0, '127.0.0.1', () => {
          res((directServer.address() as net.AddressInfo).port);
        });
      });

      t.teardown(() => {
        directServer.close();
      });

      // Start a mock gRPC server returning FAILED_PRECONDITION
      const {server, port} = await startFakeServer(call => {
        call.on('data', request => {
          if (request.start_session) {
            const err = {
              code: grpc.status.FAILED_PRECONDITION,
              details: 'SQL_DATA is not supported for this instance',
            };
            call.emit('error', err);
          }
        });
      });

      t.teardown(() => {
        server.forceShutdown();
      });

      const client = new SqlDataClient({
        instanceConnectionName: 'proj:reg:inst',
        auth: mockAuth,
        endpoint: `127.0.0.1:${port}`,
        channelCredentials: grpc.credentials.createInsecure(),
        getDirectSocket: async () =>
          net.connect({port: directPort, host: '127.0.0.1'}),
        onUnsupported: () => {
          unsupportedCalled = true;
        },
      });

      await client.start();
      const socket = client.connect();

      let receivedData = Buffer.alloc(0);
      await new Promise<void>((resolve, reject) => {
        socket.on('connect', () => {
          socket.write(testClientData);
        });
        socket.on('data', chunk => {
          receivedData = Buffer.concat([receivedData, chunk]);
          if (receivedData.equals(testDirectResponse)) {
            socket.end();
          }
        });
        socket.on('end', () => {
          resolve();
        });
        socket.on('error', err => {
          reject(err);
        });
      });

      await client.close();

      t.ok(unsupportedCalled, 'onUnsupported callback should have been called');
      t.same(
        receivedData,
        testDirectResponse,
        'client should receive direct response via fallback'
      );
    }
  );

  t.test(
    'should destroy client socket on non-FAILED_PRECONDITION error',
    async t => {
      const {server, port} = await startFakeServer(call => {
        call.on('data', request => {
          if (request.start_session) {
            const err = {
              code: grpc.status.UNAVAILABLE,
              details: 'Service unavailable',
            };
            call.emit('error', err);
          }
        });
      });

      t.teardown(() => {
        server.forceShutdown();
      });

      const client = new SqlDataClient({
        instanceConnectionName: 'proj:reg:inst',
        auth: mockAuth,
        endpoint: `127.0.0.1:${port}`,
        channelCredentials: grpc.credentials.createInsecure(),
      });

      await client.start();
      const socket = client.connect();

      let socketClosed = false;
      await new Promise<void>(resolve => {
        socket.on('connect', () => {
          socket.write(Buffer.from('hello'));
        });
        socket.on('error', () => {
          socketClosed = true;
          resolve();
        });
        socket.on('close', () => {
          socketClosed = true;
          resolve();
        });
      });

      await client.close();

      t.ok(socketClosed, 'client socket should be closed on server error');
    }
  );

  t.test('should handle server terminateSession response', async t => {
    const {server, port} = await startFakeServer(call => {
      call.on('data', request => {
        if (request.start_session) {
          call.write({
            session_metadata: {
              supported_features: ['SQL_DATA_FEATURE_UNSPECIFIED'],
            },
          });
          call.write({
            terminate_session: {
              status: {
                code: 10, // ABORTED
                message: 'Session aborted by server',
              },
            },
          });
        }
      });
    });

    t.teardown(() => {
      server.forceShutdown();
    });

    const client = new SqlDataClient({
      instanceConnectionName: 'proj:reg:inst',
      auth: mockAuth,
      endpoint: `https://127.0.0.1:${port}`,
      channelCredentials: grpc.credentials.createInsecure(),
    });

    await client.start();
    const socket = client.connect();

    let socketClosed = false;
    await new Promise<void>(resolve => {
      socket.on('connect', () => {
        socket.write(Buffer.from('hello'));
      });
      socket.on('error', () => {
        socketClosed = true;
        resolve();
      });
      socket.on('close', () => {
        socketClosed = true;
        resolve();
      });
    });

    await client.close();

    t.ok(socketClosed, 'client socket should be closed on terminateSession');
  });

  t.test(
    'should destroy active sockets when client.close() is called',
    async t => {
      const {server, port} = await startFakeServer(call => {
        call.on('data', request => {
          if (request.start_session) {
            call.write({
              session_metadata: {
                supported_features: ['SQL_DATA_FEATURE_UNSPECIFIED'],
              },
            });
          }
        });
      });

      t.teardown(() => {
        server.forceShutdown();
      });

      const client = new SqlDataClient({
        instanceConnectionName: 'proj:reg:inst',
        auth: mockAuth,
        endpoint: `127.0.0.1:${port}`,
        channelCredentials: grpc.credentials.createInsecure(),
      });

      await client.start();
      const socket = client.connect();

      let socketClosed = false;
      await new Promise<void>(resolve => {
        socket.on('connect', async () => {
          socket.on('error', () => {
            socketClosed = true;
            resolve();
          });
          socket.on('close', () => {
            socketClosed = true;
            resolve();
          });
          await client.close();
        });
      });

      t.ok(socketClosed, 'socket should be closed when client closes');
    }
  );

  t.test(
    'should call onResourceExhausted when server emits RESOURCE_EXHAUSTED error',
    async t => {
      const {server, port} = await startFakeServer(call => {
        call.on('data', request => {
          if (request.start_session) {
            call.emit('error', {
              code: grpc.status.RESOURCE_EXHAUSTED,
              details: 'Resource busy',
            });
          }
        });
      });

      t.teardown(() => {
        server.forceShutdown();
      });

      let resourceExhaustedCalled = false;
      let errorReceived: Error | undefined;

      const client = new SqlDataClient({
        instanceConnectionName: 'proj:reg:inst',
        auth: mockAuth,
        endpoint: `127.0.0.1:${port}`,
        channelCredentials: grpc.credentials.createInsecure(),
        onResourceExhausted: err => {
          resourceExhaustedCalled = true;
          errorReceived = err;
        },
      });

      await client.start();
      t.teardown(async () => {
        await client.close();
      });

      const socket = client.connect();
      await new Promise<void>(resolve => {
        socket.on('connect', () => {
          socket.write(Buffer.from('hello'));
        });
        socket.on('error', () => {
          resolve();
        });
        socket.on('close', () => {
          resolve();
        });
      });

      t.ok(
        resourceExhaustedCalled,
        'onResourceExhausted should be called on RESOURCE_EXHAUSTED error'
      );
      t.ok(errorReceived, 'should receive the error');
    }
  );

  t.test(
    'should call onResourceExhausted when server sends terminateSession with RESOURCE_EXHAUSTED',
    async t => {
      const {server, port} = await startFakeServer(call => {
        call.on('data', request => {
          if (request.start_session) {
            call.write({
              terminate_session: {
                status: {
                  code: grpc.status.RESOURCE_EXHAUSTED,
                  message: 'Server resource exhausted',
                },
              },
            });
          }
        });
      });

      t.teardown(() => {
        server.forceShutdown();
      });

      let resourceExhaustedCalled = false;

      const client = new SqlDataClient({
        instanceConnectionName: 'proj:reg:inst',
        auth: mockAuth,
        endpoint: `127.0.0.1:${port}`,
        channelCredentials: grpc.credentials.createInsecure(),
        onResourceExhausted: () => {
          resourceExhaustedCalled = true;
        },
      });

      await client.start();
      t.teardown(async () => {
        await client.close();
      });

      const socket = client.connect();
      await new Promise<void>(resolve => {
        socket.on('connect', () => {
          socket.write(Buffer.from('hello'));
        });
        socket.on('error', () => {
          resolve();
        });
        socket.on('close', () => {
          resolve();
        });
      });

      t.ok(
        resourceExhaustedCalled,
        'onResourceExhausted should be called on terminateSession with RESOURCE_EXHAUSTED'
      );
    }
  );

  t.test('should call onSuccess on first server data packet', async t => {
    const {server, port} = await startFakeServer(call => {
      call.on('data', request => {
        if (request.start_session) {
          call.write({
            data: {
              data: Buffer.from('hello from server'),
            },
          });
        }
      });
    });

    t.teardown(() => {
      server.forceShutdown();
    });

    let successCalled = false;

    const client = new SqlDataClient({
      instanceConnectionName: 'proj:reg:inst',
      auth: mockAuth,
      endpoint: `127.0.0.1:${port}`,
      channelCredentials: grpc.credentials.createInsecure(),
      onSuccess: () => {
        successCalled = true;
      },
    });

    await client.start();
    t.teardown(async () => {
      await client.close();
    });

    const socket = client.connect();
    await new Promise<void>(resolve => {
      socket.on('data', () => {
        socket.end();
        resolve();
      });
    });

    t.ok(successCalled, 'onSuccess should be called when data packet arrives');
  });
});
