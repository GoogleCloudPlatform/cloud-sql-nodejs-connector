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
import t from 'tap';
import {AuthTypes} from '../src/auth-types';
import {Connector} from '../src/connector';
import {IpAddressTypes} from '../src/ip-addresses';
import {
  ComputePlatform,
  MetricAttributes,
  MetricRecorder,
  STATUS_RESOURCE_EXHAUSTED,
} from '../src/telemetry';
import {CA_CERT, CLIENT_CERT, CLIENT_KEY} from './fixtures/certs';
import {setupCredentials} from './fixtures/setup-credentials';

class CountingRecorder implements MetricRecorder {
  engine = 'unknown';
  openConnections = 0;
  openCount: MetricAttributes[] = [];
  closedCount: MetricAttributes[] = [];
  latencies: Array<{attrs: MetricAttributes; ms: number}> = [];
  durations: Array<{attrs: MetricAttributes; s: number}> = [];

  setDatabaseEngine(engine: string): void {
    this.engine = engine;
  }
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
  t.equal(cDefault.telemetry.enabled, true);
  await cDefault.closeAsync();

  const cOff = new Connector({enableBuiltInMetrics: false});
  t.equal(cOff.telemetry.enabled, false);
  await cOff.closeAsync();

  const cCustom = new Connector({
    sqlAdminAPIEndpoint: 'https://custom.internal.example',
  });
  t.equal(cCustom.telemetry.enabled, false);
  await cCustom.closeAsync();

  const cCustomOn = new Connector({
    sqlAdminAPIEndpoint: 'https://custom.internal.example',
    enableBuiltInMetrics: true,
  });
  t.equal(cCustomOn.telemetry.enabled, true);
  await cCustomOn.closeAsync();

  const cGapi = new Connector({
    sqlAdminAPIEndpoint: 'https://staging-sqladmin.sandbox.googleapis.com',
  });
  t.equal(cGapi.telemetry.enabled, true);
  await cGapi.closeAsync();

  const cTpc = new Connector({universeDomain: 'example-universe.com'});
  t.equal(cTpc.telemetry.enabled, false);
  await cTpc.closeAsync();

  const cTpcOn = new Connector({
    universeDomain: 'example-universe.com',
    enableBuiltInMetrics: true,
  });
  t.equal(cTpcOn.telemetry.enabled, true);
  await cTpcOn.closeAsync();
});

t.test('computePlatform validation and applicationName', async t => {
  setupCredentials(t);

  const c = new Connector({
    applicationName: 'payments-api',
    computePlatform: ComputePlatform.GKE,
  });
  t.equal(c.telemetry.applicationName, 'payments-api');
  t.equal(c.telemetry.configuredComputePlatform, ComputePlatform.GKE);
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
    connector.telemetry.setRecorderForTests(
      'my-project:us-east1:my-instance',
      rec
    );

    const driverOpts = await connector.getOptions({
      instanceConnectionName: 'my-project:us-east1:my-instance',
      ipType: IpAddressTypes.PUBLIC,
      authType: AuthTypes.IAM,
    });
    t.equal(rec.engine, 'postgresql');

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

t.test('SQL Data cooldown records resource_exhausted failure', async t => {
  setupCredentials(t);

  const connector = new Connector();
  const rec = new CountingRecorder();
  connector.telemetry.setRecorderForTests(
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
