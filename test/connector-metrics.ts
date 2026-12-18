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

import {EventEmitter} from 'node:events';
import {Duplex} from 'node:stream';
import * as grpc from '@grpc/grpc-js';
import {GoogleAuth} from 'google-auth-library';
import t from 'tap';
import {AuthTypes} from '../src/auth-types';
import {Connector} from '../src/connector';
import {IpAddressTypes} from '../src/ip-addresses';
import {
  ComputePlatform,
  MetricAttributes,
  MetricRecorder,
  STATUS_AUTH_ERROR,
  STATUS_REFRESH_FAILED_ERROR,
  STATUS_RESOURCE_EXHAUSTED,
  TelemetryManager,
  TelemetryManagerOptions,
} from '../src/telemetry';
import * as telemetryModule from '../src/telemetry';
import {CA_CERT, CLIENT_CERT, CLIENT_KEY} from './fixtures/certs';
import {setupCredentials} from './fixtures/setup-credentials';

class StubTelemetryManager extends TelemetryManager {
  constructor(opts: TelemetryManagerOptions) {
    super({
      ...opts,
      monitoringClientFactory: () => {
        throw new Error('no Cloud Monitoring client in unit tests');
      },
      metadataFetcher: async () => undefined,
    });
  }
}

const stubTelemetryModule = {
  ...telemetryModule,
  TelemetryManager: StubTelemetryManager,
};

function getTelemetry(connector: Connector): TelemetryManager {
  return (connector as unknown as {telemetry: TelemetryManager}).telemetry;
}

class CountingRecorder implements MetricRecorder {
  openConnections = 0;
  openCount: MetricAttributes[] = [];
  closedCount: MetricAttributes[] = [];
  latencies: Array<{attrs: MetricAttributes; ms: number}> = [];
  durations: Array<{attrs: MetricAttributes; s: number}> = [];

  recordOpenConnection(): void {
    this.openConnections += 1;
  }
  recordClosedConnection(): void {
    this.openConnections -= 1;
  }
  recordClosedConnectionCount(attrs: MetricAttributes): void {
    this.closedCount.push(attrs);
  }
  recordConnectLatencies(attrs: MetricAttributes, latencyMs: number): void {
    this.latencies.push({attrs, ms: latencyMs});
  }
  recordConnectionDuration(attrs: MetricAttributes, durationSec: number): void {
    this.durations.push({attrs, s: durationSec});
  }
  recordOpenConnectionCount(attrs: MetricAttributes): void {
    this.openCount.push(attrs);
  }
}

t.test('default metrics gating for universe and custom endpoints', async t => {
  setupCredentials(t);

  const cDefault = new Connector();
  t.equal(getTelemetry(cDefault).enabled, true);
  await cDefault.closeAsync();

  const cOff = new Connector({enableBuiltInMetrics: false});
  t.equal(getTelemetry(cOff).enabled, false);
  await cOff.closeAsync();

  const cCustom = new Connector({
    sqlAdminAPIEndpoint: 'https://custom.internal.example',
  });
  t.equal(getTelemetry(cCustom).enabled, false);
  await cCustom.closeAsync();

  const cCustomSqlData = new Connector({
    sqlDataEndpoint: 'https://custom-sqldata.internal.example',
  });
  t.equal(getTelemetry(cCustomSqlData).enabled, false);
  await cCustomSqlData.closeAsync();

  const cCustomOnDefaultUniverse = new Connector({
    sqlAdminAPIEndpoint: 'https://custom.internal.example',
    enableBuiltInMetrics: true,
  });
  t.equal(
    getTelemetry(cCustomOnDefaultUniverse).enabled,
    false,
    'refuses export when custom non-default endpoint is paired with default universe'
  );
  await cCustomOnDefaultUniverse.closeAsync();

  const cCustomSqlDataOnDefaultUniverse = new Connector({
    sqlDataEndpoint: 'https://custom-sqldata.internal.example',
    enableBuiltInMetrics: true,
  });
  t.equal(
    getTelemetry(cCustomSqlDataOnDefaultUniverse).enabled,
    false,
    'refuses export when custom sqlDataEndpoint is paired with default universe'
  );
  await cCustomSqlDataOnDefaultUniverse.closeAsync();

  const cCustomOnCustomUniverse = new Connector({
    sqlAdminAPIEndpoint: 'https://sqladmin.example-universe.com',
    universeDomain: 'example-universe.com',
    enableBuiltInMetrics: true,
  });
  t.equal(getTelemetry(cCustomOnCustomUniverse).enabled, true);
  await cCustomOnCustomUniverse.closeAsync();

  const cGapi = new Connector({
    sqlAdminAPIEndpoint: 'https://us-central1-sqladmin.googleapis.com',
  });
  t.equal(getTelemetry(cGapi).enabled, true);
  await cGapi.closeAsync();

  const cTpc = new Connector({universeDomain: 'example-universe.com'});
  t.equal(getTelemetry(cTpc).enabled, false);
  await cTpc.closeAsync();

  const cTpcOn = new Connector({
    universeDomain: 'example-universe.com',
    enableBuiltInMetrics: true,
  });
  t.equal(getTelemetry(cTpcOn).enabled, true);
  await cTpcOn.closeAsync();
});

t.test('computePlatform validation and applicationName', async t => {
  setupCredentials(t);

  const c = new Connector({
    applicationName: 'payments-api',
    computePlatform: ComputePlatform.GKE,
  });
  t.equal(getTelemetry(c).applicationName, 'payments-api');
  t.equal(getTelemetry(c).configuredComputePlatform, ComputePlatform.GKE);
  await c.closeAsync();

  t.throws(
    () => new Connector({computePlatform: 'bogus'}),
    {code: 'EINVALIDOPTION'},
    'rejects invalid computePlatform'
  );
});

t.test(
  'direct socket lifecycle records open, latency, and idempotent close',
  async t => {
    setupCredentials(t);

    const fakeSocket = new EventEmitter() as unknown as {
      once: EventEmitter['once'];
      emit: EventEmitter['emit'];
      destroy: () => void;
    };
    fakeSocket.destroy = () => {};

    const {Connector: MockConnector} = t.mockRequire('../src/connector', {
      '../src/telemetry': stubTelemetryModule,
      '../src/sqladmin-fetcher': {
        CONNECTOR_VERSION: '1.13.2',
        SQLAdminFetcher: class {
          usedDefaultCredentials = false;
          metricsAuth = {};
          adminAuth = {};
          getInstanceMetadata() {
            return Promise.resolve({
              ipAddresses: {public: '127.0.0.1'},
              serverCaCert: {
                cert: CA_CERT,
                expirationTime: '2033-01-06T10:00:00.232Z',
              },
              serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
              dnsName: '',
              databaseVersion: 'POSTGRES_16',
            });
          }
          getEphemeralCertificate() {
            return Promise.resolve({
              cert: CLIENT_CERT,
              expirationTime: '2033-01-06T10:00:00.232Z',
            });
          }
        },
      },
      '../src/cloud-sql-instance': t.mockRequire('../src/cloud-sql-instance', {
        '../src/crypto': {
          generateKeys: async () => ({
            publicKey: '-----BEGIN PUBLIC KEY-----',
            privateKey: CLIENT_KEY,
          }),
        },
      }),
      '../src/socket': {
        ...t.mockRequire('../src/socket', {}),
        getSocket: () => fakeSocket,
      },
    });

    const connector = new MockConnector();
    const rec = new CountingRecorder();
    getTelemetry(connector).setRecorderForTests(
      'my-project:us-east1:my-instance',
      rec
    );

    const driverOpts = await connector.getOptions({
      instanceConnectionName: 'my-project:us-east1:my-instance',
      ipType: IpAddressTypes.PUBLIC,
      authType: AuthTypes.IAM,
    });

    driverOpts.stream();
    fakeSocket.emit('secureConnect');
    t.equal(rec.openConnections, 1);
    t.equal(rec.openCount.length, 1);
    t.equal(rec.openCount[0].attemptStatus, 'success');
    t.equal(rec.latencies.length, 1);

    fakeSocket.emit('close');
    fakeSocket.emit('close');
    t.equal(rec.openConnections, 0);
    t.equal(rec.closedCount.length, 1);
    t.equal(rec.durations.length, 1);

    await connector.closeAsync();
  }
);

t.test(
  'openCloseHooks drain on closeAsync and Symbol.asyncDispose',
  async t => {
    setupCredentials(t);

    for (const method of ['closeAsync', 'asyncDispose'] as const) {
      const fakeSocket = new EventEmitter() as unknown as {
        once: EventEmitter['once'];
        emit: EventEmitter['emit'];
        destroy: () => void;
      };
      fakeSocket.destroy = () => {};

      const {Connector: MockConnector} = t.mockRequire('../src/connector', {
        '../src/sqladmin-fetcher': {
          CONNECTOR_VERSION: '1.13.2',
          SQLAdminFetcher: class {
            usedDefaultCredentials = false;
            metricsAuth = {};
            adminAuth = {};
            getInstanceMetadata() {
              return Promise.resolve({
                ipAddresses: {public: '127.0.0.1'},
                serverCaCert: {
                  cert: CA_CERT,
                  expirationTime: '2033-01-06T10:00:00.232Z',
                },
                serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
                dnsName: '',
                databaseVersion: 'POSTGRES_16',
              });
            }
            getEphemeralCertificate() {
              return Promise.resolve({
                cert: CLIENT_CERT,
                expirationTime: '2033-01-06T10:00:00.232Z',
              });
            }
          },
        },
        '../src/cloud-sql-instance': t.mockRequire(
          '../src/cloud-sql-instance',
          {
            '../src/crypto': {
              generateKeys: async () => ({
                publicKey: '-----BEGIN PUBLIC KEY-----',
                privateKey: CLIENT_KEY,
              }),
            },
          }
        ),
        '../src/socket': {
          ...t.mockRequire('../src/socket', {}),
          getSocket: () => fakeSocket,
        },
      });

      const connector = new MockConnector();
      const rec = new CountingRecorder();
      getTelemetry(connector).setRecorderForTests(
        'my-project:us-east1:my-instance',
        rec
      );

      const driverOpts = await connector.getOptions({
        instanceConnectionName: 'my-project:us-east1:my-instance',
        ipType: IpAddressTypes.PUBLIC,
      });
      driverOpts.stream();
      fakeSocket.emit('secureConnect');
      t.equal(rec.openConnections, 1, `${method}: opened`);

      // Close connector without emitting socket 'close' first.
      if (method === 'closeAsync') {
        await connector.closeAsync();
      } else {
        await connector[Symbol.asyncDispose]();
      }
      t.equal(rec.openConnections, 0, `${method}: drained open_connections`);
      t.equal(rec.closedCount.length, 1, `${method}: recorded closed count`);
      t.equal(rec.durations.length, 1, `${method}: recorded duration`);
    }
  }
);

t.test('SQL Data cooldown records resource_exhausted failure', async t => {
  setupCredentials(t);

  const connector = new Connector();
  const rec = new CountingRecorder();
  getTelemetry(connector).setRecorderForTests(
    'my-project:us-east1:my-instance',
    rec
  );
  // Seed active cooldown state directly.
  const states = (
    connector as unknown as {
      sqlDataStates: Map<
        string,
        {allowed: boolean; cooldownUntil: number; backoffCounter: number}
      >;
    }
  ).sqlDataStates;
  states.set('my-project:us-east1:my-instance', {
    allowed: true,
    cooldownUntil: Date.now() + 60_000,
    backoffCounter: 1,
  });

  await t.rejects(
    connector.getOptions({
      instanceConnectionName: 'my-project:us-east1:my-instance',
      ipType: IpAddressTypes.SQL_DATA,
    }),
    {code: 'ERESOURCEEXHAUSTED'}
  );
  t.equal(rec.openConnections, 0);
  t.equal(rec.openCount.length, 1);
  t.equal(rec.openCount[0].attemptStatus, STATUS_RESOURCE_EXHAUSTED);
  t.equal(rec.openCount[0].ipType, IpAddressTypes.SQL_DATA);
  t.equal(rec.latencies.length, 1);

  connector.close();
});

t.test(
  'SQL Data terminateSession on first frame records error, not success',
  async t => {
    setupCredentials(t);

    let activeStream: Duplex | undefined;
    const {Connector: MockConnector} = t.mockRequire('../src/connector', {
      '../src/telemetry': stubTelemetryModule,
      '../src/sql-data-client': t.mockRequire('../src/sql-data-client', {
        '@google-cloud/sql': {
          v1beta4: {
            SqlDataServiceClient: class {
              async initialize() {}
              streamSqlData() {
                activeStream = new Duplex({
                  objectMode: true,
                  write(_chunk, _encoding, callback) {
                    callback();
                  },
                  read() {},
                });
                return activeStream;
              }
              async close() {}
            },
          },
        },
      }),
    });

    const connector = new MockConnector({auth: new GoogleAuth()});
    const rec = new CountingRecorder();
    getTelemetry(connector).setRecorderForTests(
      'my-project:us-east1:my-instance',
      rec
    );

    const driverOpts = await connector.getOptions({
      instanceConnectionName: 'my-project:us-east1:my-instance',
      ipType: IpAddressTypes.SQL_DATA,
    });
    const sock = driverOpts.stream();
    sock.on('error', () => {});

    // Wait for streamSqlData to be opened by the local proxy.
    for (let i = 0; i < 50 && !activeStream; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    t.ok(activeStream, 'SQL Data stream created');

    const closed = new Promise<void>(resolve => sock.once('close', resolve));
    activeStream!.push({
      terminateSession: {
        status: {
          code: grpc.status.PERMISSION_DENIED,
          message: 'denied before start',
        },
      },
    });
    await closed;
    await connector.closeAsync();

    t.equal(rec.openConnections, 0, 'open_connections stays 0');
    t.equal(rec.openCount.length, 1, 'recorded single failed dial attempt');
    t.equal(
      rec.openCount[0].attemptStatus,
      STATUS_AUTH_ERROR,
      'classified terminateSession gRPC PERMISSION_DENIED as auth_error'
    );
    t.equal(rec.closedCount.length, 0, 'did not record closed count');
  }
);

t.test(
  'SQL Data close tearing down unestablished socket does not fabricate success',
  async t => {
    setupCredentials(t);

    let activeStream: Duplex | undefined;
    const {Connector: MockConnector} = t.mockRequire('../src/connector', {
      '../src/telemetry': stubTelemetryModule,
      '../src/sql-data-client': t.mockRequire('../src/sql-data-client', {
        '@google-cloud/sql': {
          v1beta4: {
            SqlDataServiceClient: class {
              async initialize() {}
              streamSqlData() {
                activeStream = new Duplex({
                  objectMode: true,
                  write(_chunk, _encoding, callback) {
                    callback();
                  },
                  read() {},
                });
                return activeStream;
              }
              async close() {}
            },
          },
        },
      }),
    });

    const connector = new MockConnector({auth: new GoogleAuth()});
    const rec = new CountingRecorder();
    getTelemetry(connector).setRecorderForTests(
      'my-project:us-east1:my-instance',
      rec
    );

    const driverOpts = await connector.getOptions({
      instanceConnectionName: 'my-project:us-east1:my-instance',
      ipType: IpAddressTypes.SQL_DATA,
    });
    const sock = driverOpts.stream();
    sock.on('error', () => {});

    for (let i = 0; i < 50 && !activeStream; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    t.ok(activeStream, 'SQL Data stream created');

    // Close connector before any server frame arrives.
    await connector.closeAsync();

    t.equal(rec.openConnections, 0);
    t.equal(rec.openCount.length, 0, 'no fabricated success dial on teardown');
    t.equal(rec.closedCount.length, 0);
  }
);

t.test(
  'SQL Data fallback getFallbackIpType failure records refresh_failed_error',
  async t => {
    setupCredentials(t);

    const {Connector: MockConnector} = t.mockRequire('../src/connector', {
      '../src/telemetry': stubTelemetryModule,
      '../src/sqladmin-fetcher': {
        CONNECTOR_VERSION: '1.13.2',
        SQLAdminFetcher: class {
          usedDefaultCredentials = false;
          metricsAuth = {};
          adminAuth = {};
          getInstanceMetadata() {
            return Promise.reject(new Error('admin metadata failed'));
          }
        },
      },
    });

    const connector = new MockConnector();
    const rec = new CountingRecorder();
    getTelemetry(connector).setRecorderForTests(
      'my-project:us-east1:my-instance',
      rec
    );
    const states = (
      connector as unknown as {
        sqlDataStates: Map<
          string,
          {allowed: boolean; cooldownUntil: number; backoffCounter: number}
        >;
      }
    ).sqlDataStates;
    states.set('my-project:us-east1:my-instance', {
      allowed: false,
      cooldownUntil: 0,
      backoffCounter: 0,
    });

    await t.rejects(
      connector.getOptions({
        instanceConnectionName: 'my-project:us-east1:my-instance',
        ipType: IpAddressTypes.SQL_DATA,
      }),
      /admin metadata failed/
    );
    t.equal(rec.openCount.length, 1);
    t.equal(rec.openCount[0].attemptStatus, STATUS_REFRESH_FAILED_ERROR);
    await connector.closeAsync();
  }
);

t.test(
  'concurrent closeAsync calls share one promise and await tunnel close before telemetry shutdown',
  async t => {
    setupCredentials(t);

    const events: string[] = [];
    let releaseTunnelClose!: () => void;
    let tunnelCloseStarted!: () => void;
    const tunnelCloseStartedPromise = new Promise<void>(resolve => {
      tunnelCloseStarted = resolve;
    });
    const tunnelCloseGate = new Promise<void>(resolve => {
      releaseTunnelClose = resolve;
    });

    const {Connector: MockConnector} = t.mockRequire('../src/connector', {
      '../src/telemetry': stubTelemetryModule,
      '../src/sql-data-client': {
        SqlDataClient: class {
          async start() {
            return 54321;
          }
          async close() {
            events.push('tunnel.close:start');
            tunnelCloseStarted();
            await tunnelCloseGate;
            events.push('tunnel.close:end');
          }
        },
      },
    });

    const connector = new MockConnector();
    await connector.getOptions({
      instanceConnectionName: 'my-project:us-east1:my-instance',
      ipType: IpAddressTypes.SQL_DATA,
    });

    const telemetry = getTelemetry(connector);
    const origShutdown = telemetry.shutdown.bind(telemetry);
    telemetry.shutdown = async () => {
      events.push('telemetry.shutdown');
      await origShutdown();
    };

    const p1 = connector.closeAsync();
    await tunnelCloseStartedPromise;
    const p2 = connector.closeAsync();
    t.equal(p1, p2, 'concurrent closeAsync calls share the same promise');
    t.same(
      events,
      ['tunnel.close:start'],
      'telemetry.shutdown has not started while tunnel.close is pending'
    );

    releaseTunnelClose();
    await Promise.all([p1, p2]);
    t.same(events, [
      'tunnel.close:start',
      'tunnel.close:end',
      'telemetry.shutdown',
    ]);
  }
);

t.test(
  'closeAsync during getOptions and tunnel.start throws ERRCLOSED without leaking SqlDataClient',
  async t => {
    setupCredentials(t);

    let releaseStart!: () => void;
    let startEntered!: () => void;
    const startEnteredPromise = new Promise<void>(resolve => {
      startEntered = resolve;
    });
    const startGate = new Promise<void>(resolve => {
      releaseStart = resolve;
    });
    let closeCount = 0;

    const {Connector: MockConnector} = t.mockRequire('../src/connector', {
      '../src/telemetry': stubTelemetryModule,
      '../src/sql-data-client': {
        SqlDataClient: class {
          async start() {
            startEntered();
            await startGate;
            return 54321;
          }
          async close() {
            closeCount += 1;
          }
        },
      },
    });

    const connector = new MockConnector();
    const optsPromise = connector.getOptions({
      instanceConnectionName: 'my-project:us-east1:my-instance',
      ipType: IpAddressTypes.SQL_DATA,
    });
    await startEnteredPromise;

    const closePromise = connector.closeAsync();
    releaseStart();

    await t.rejects(optsPromise, {code: 'ERRCLOSED'});
    await closePromise;
    t.ok(
      closeCount >= 1,
      'SqlDataClient.close() called when connector closed during tunnel.start()'
    );
  }
);

t.test(
  'per-call custom non-default ConnectionOptions.sqlDataEndpoint suppresses metrics on default universe',
  async t => {
    setupCredentials(t);

    let activeStream: Duplex | undefined;
    const {Connector: MockConnector} = t.mockRequire('../src/connector', {
      '../src/telemetry': stubTelemetryModule,
      '../src/sql-data-client': t.mockRequire('../src/sql-data-client', {
        '@google-cloud/sql': {
          v1beta4: {
            SqlDataServiceClient: class {
              async initialize() {}
              streamSqlData() {
                activeStream = new Duplex({
                  objectMode: true,
                  write(_chunk, _encoding, callback) {
                    callback();
                  },
                  read() {},
                });
                return activeStream;
              }
              async close() {}
            },
          },
        },
      }),
    });

    const connector = new MockConnector({auth: new GoogleAuth()});
    const rec = new CountingRecorder();
    getTelemetry(connector).setRecorderForTests(
      'my-project:us-east1:my-instance',
      rec
    );

    const driverOpts = await connector.getOptions({
      instanceConnectionName: 'my-project:us-east1:my-instance',
      ipType: IpAddressTypes.SQL_DATA,
      sqlDataEndpoint: 'https://custom-sqldata.internal.example',
    });
    const sock = driverOpts.stream();
    sock.on('error', () => {});

    for (let i = 0; i < 50 && !activeStream; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    t.ok(activeStream, 'SQL Data stream created');

    const gotData = new Promise<void>(resolve => sock.once('data', resolve));
    activeStream!.push({data: {data: Buffer.from('ok')}});
    await gotData;

    await connector.closeAsync();

    t.equal(
      rec.openCount.length,
      0,
      'no dial attempts recorded for custom non-default sqlDataEndpoint'
    );
    t.equal(rec.openConnections, 0);
    t.equal(rec.closedCount.length, 0);
  }
);
