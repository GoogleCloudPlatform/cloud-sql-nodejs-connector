// Copyright 2023 Google LLC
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
import {AddressInfo, createServer, Socket} from 'node:net';
import {Duplex} from 'node:stream';
import * as grpc from '@grpc/grpc-js';
import {v1beta4} from '@google-cloud/sql';
import {AuthClient} from 'google-auth-library';
import t from 'tap';
import {Connector, ConnectorOptions, cooldownBackoff} from '../src/connector';
import {telemetryConfig} from '../src/telemetry';
import {setupCredentials} from './fixtures/setup-credentials';
import {setUniverseDomainEnv} from './fixtures/setup-universe-domain';
import {IpAddressTypes} from '../src/ip-addresses';
import {CA_CERT, CLIENT_CERT, CLIENT_KEY} from './fixtures/certs';
import {AuthTypes} from '../src/auth-types';
import {SQLAdminFetcherOptions} from '../src/sqladmin-fetcher';
import {SqlDataClientOptions} from '../src/sql-data-client';
import {SocketOptions} from '../src/socket';

t.test('Connector', async t => {
  setupCredentials(t); // setup google-auth credentials mocks

  // mocks sql admin fetcher and generateKeys modules
  // so that they can return a deterministic result
  const {Connector} = t.mockRequire('../src/connector', {
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        getInstanceMetadata() {
          return Promise.resolve({
            ipAddresses: {
              public: '127.0.0.1',
            },
            serverCaCert: {
              cert: CA_CERT,
              expirationTime: '2033-01-06T10:00:00.232Z',
            },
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
  });

  const connector = new Connector();
  const opts = await connector.getOptions({
    ipType: 'PUBLIC',
    instanceConnectionName: 'my-project:us-east1:my-instance',
  });
  t.same(
    typeof opts.stream,
    'function',
    'should return expected factory method'
  );
  connector.close();
});

t.test('Connector missing instance info error', async t => {
  setupCredentials(t); // setup google-auth credentials mocks

  // mocks sql admin fetcher and generateKeys modules
  // so that they can return a deterministic result
  const {Connector} = t.mockRequire('../src/connector', {
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        getInstanceMetadata() {
          return Promise.resolve({
            ipAddresses: {
              public: '127.0.0.1',
            },
            serverCaCert: {
              cert: CA_CERT,
              expirationTime: '2033-01-06T10:00:00.232Z',
            },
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
    '../src/cloud-sql-instance': {
      CloudSQLInstance: {
        async getCloudSQLInstance() {
          return null;
        },
      },
    },
  });

  const connector = new Connector();
  const opts = await connector.getOptions({
    ipType: 'PUBLIC',
    authType: 'PASSWORD',
    instanceConnectionName: 'foo:bar:baz',
  });
  t.throws(
    () => {
      opts.stream(); // calls factory method that returns new socket
    },
    {
      message: 'Cannot find info for instance: foo:bar:baz',
      code: 'ENOINSTANCEINFO',
    },
    'should throw a missing instance info error'
  );
});

t.test('Connector bad instance info error', async t => {
  setupCredentials(t); // setup google-auth credentials mocks

  // mocks sql admin fetcher and generateKeys modules
  // so that they can return a deterministic result
  const {Connector} = t.mockRequire('../src/connector', {
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        getInstanceMetadata() {
          return Promise.resolve({
            ipAddresses: {
              public: '127.0.0.1',
            },
            serverCaCert: {
              cert: CA_CERT,
              expirationTime: '2033-01-06T10:00:00.232Z',
            },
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
    '../src/cloud-sql-instance': {
      CloudSQLInstance: {
        async getCloudSQLInstance() {
          return {
            ipType: 'PUBLIC',
          };
        },
      },
    },
  });

  const connector = new Connector();
  const opts = await connector.getOptions({
    ipType: 'PUBLIC',
    authType: 'PASSWORD',
    instanceConnectionName: 'foo:bar:baz',
  });
  t.throws(
    () => {
      opts.stream(); // calls factory method that returns new socket
    },
    {
      code: 'EBADINSTANCEINFO',
    },
    'should throw a invalid instance info error'
  );
});

t.test('start only a single instance info per connection name', async t => {
  setupCredentials(t); // setup google-auth credentials mocks
  let hasInstance = false;

  // mocks sql admin fetcher and generateKeys modules
  // so that they can return a deterministic result
  const {Connector} = t.mockRequire('../src/connector', {
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        getInstanceMetadata() {
          return Promise.resolve({
            ipAddresses: {
              public: '127.0.0.1',
            },
            serverCaCert: {
              cert: CA_CERT,
              expirationTime: '2033-01-06T10:00:00.232Z',
            },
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
    '../src/cloud-sql-instance': {
      CloudSQLInstance: {
        async getCloudSQLInstance() {
          if (hasInstance) {
            throw new Error('should only initialize once');
          }
          hasInstance = true;
          return {
            ipType: IpAddressTypes.PUBLIC,
            authType: AuthTypes.PASSWORD,
            checkDomainChanged() {},
            isClosed() {
              return false;
            },
          };
        },
      },
    },
  });

  const connector = new Connector();
  await connector.getOptions({
    ipType: 'PUBLIC',
    authType: 'PASSWORD',
    instanceConnectionName: 'foo:bar:baz',
  });
  await connector.getOptions({
    ipType: 'PUBLIC',
    authType: 'PASSWORD',
    instanceConnectionName: 'foo:bar:baz',
  });
});

t.test(
  'Connector with mismatching auth type creates separate instances',
  async t => {
    setupCredentials(t);
    let instancesCreated = 0;
    // mocks sql admin fetcher and generateKeys modules
    // so that they can return a deterministic result
    const {Connector} = t.mockRequire('../src/connector', {
      '../src/sqladmin-fetcher': {
        SQLAdminFetcher: class {
          getInstanceMetadata() {
            return Promise.resolve({
              ipAddresses: {
                public: '127.0.0.1',
              },
              serverCaCert: {
                cert: CA_CERT,
                expirationTime: '2033-01-06T10:00:00.232Z',
              },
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
      '../src/cloud-sql-instance': {
        CloudSQLInstance: {
          async getCloudSQLInstance() {
            instancesCreated++;
            return {
              ipType: IpAddressTypes.PUBLIC,
              authType: AuthTypes.PASSWORD,
            };
          },
        },
      },
    });

    const connector = new Connector();
    await connector.getOptions({
      ipType: 'PUBLIC',
      authType: 'PASSWORD',
      instanceConnectionName: 'foo:bar:baz',
    });

    await connector.getOptions({
      ipType: 'PUBLIC',
      authType: 'IAM',
      instanceConnectionName: 'foo:bar:baz',
    });

    t.same(
      instancesCreated,
      2,
      'An instance created for each different configuration'
    );
  }
);

t.test('Connector, supporting Tedious driver', async t => {
  setupCredentials(t); // setup google-auth credentials mocks

  // mocks sql admin fetcher and generateKeys modules
  // so that they can return a deterministic result
  const {Connector} = t.mockRequire('../src/connector', {
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        getInstanceMetadata() {
          return Promise.resolve({
            ipAddresses: {
              public: '127.0.0.1',
            },
            serverCaCert: {
              cert: CA_CERT,
              expirationTime: '2033-01-06T10:00:00.232Z',
            },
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
  });

  // mocks internal getOptions, asserts the stream factory method is called
  const getOptions = Connector.prototype.getOptions;
  Connector.prototype.getOptions = () => ({
    stream: () => 'TLSSocket',
  });
  t.teardown(() => {
    Connector.prototype.getOptions = getOptions; // restore original method
  });

  const connector = new Connector();
  const opts = await connector.getTediousOptions({
    ipType: 'PUBLIC',
    instanceConnectionName: 'my-project:us-east1:my-instance',
  });
  t.same(
    await opts.connector(),
    'TLSSocket', // assert a TLSSocket string as mocked before initialization
    'should define factory method option'
  );
  t.same(opts.encrypt, false, 'should not use driver ssl option');
  connector.close();
});

t.test('Connector using IAM with Tedious driver', async t => {
  setupCredentials(t); // setup google-auth credentials mocks

  const connector = new Connector();
  t.rejects(
    connector.getTediousOptions({
      authType: AuthTypes.IAM,
      ipType: IpAddressTypes.PUBLIC,
      instanceConnectionName: 'my-project:us-east1:my-instance',
    }),
    {
      message: 'Tedious does not support Auto IAM DB Authentication',
      code: 'ENOIAM',
    },
    'should throw a missing iam support error'
  );
});

t.test('Connector force refresh on socket connection error', async t => {
  setupCredentials(t); // setup google-auth credentials mocks

  // Mocks CloudSQLInstance to spy on forceRefresh calls
  let forceRefresh = false;
  const {CloudSQLInstance} = t.mockRequire('../src/cloud-sql-instance', {
    '../src/crypto': {
      generateKeys: async () => ({
        publicKey: '-----BEGIN PUBLIC KEY-----',
        privateKey: CLIENT_KEY,
      }),
    },
  });
  CloudSQLInstance.prototype.forceRefresh = async () => {
    forceRefresh = true;
  };

  // mocks sql admin fetcher and generateKeys modules
  // so that they can return a deterministic result
  const {Connector} = t.mockRequire('../src/connector', {
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        getInstanceMetadata() {
          return Promise.resolve({
            ipAddresses: {
              public: '127.0.0.1',
            },
            serverCaCert: {
              cert: CA_CERT,
              expirationTime: '2033-01-06T10:00:00.232Z',
            },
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
    '../src/cloud-sql-instance': {
      CloudSQLInstance,
    },
    '../src/socket': {
      getSocket() {
        const mockSocket = new EventEmitter();
        setTimeout(() => {
          mockSocket.emit('error');
        }, 1);
        return mockSocket;
      },
    },
  });

  const connector = new Connector();
  const opts = await connector.getOptions({
    ipType: 'PUBLIC',
    instanceConnectionName: 'my-project:us-east1:my-instance',
  });
  const socket = opts.stream();
  await new Promise((res): void => {
    socket.on('error', () => {
      setTimeout(() => {
        t.ok(forceRefresh, 'should call CloudSQLInstance.forceRefresh');
        res(null);
      }, 1);
    });
  });
  connector.close();
});

t.test('Connector, custom sqlAdminAPIEndpoint', async t => {
  const expectedsqlAdminAPIEndpoint = 'https://sqladmin.mydomain.com';
  let actualsqlAdminAPIEndpoint: string | undefined;
  // mocks sql admin fetcher to check that the custom
  // sqlAdminAPIEndpoint is correctly passed into it
  const {Connector} = t.mockRequire('../src/connector', {
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        constructor({sqlAdminAPIEndpoint}: SQLAdminFetcherOptions) {
          actualsqlAdminAPIEndpoint = sqlAdminAPIEndpoint;
        }
      },
    },
  });

  new Connector({sqlAdminAPIEndpoint: expectedsqlAdminAPIEndpoint});

  t.same(actualsqlAdminAPIEndpoint, expectedsqlAdminAPIEndpoint);
});

t.test('Connector, custom universeDomain', async t => {
  const expectedUniverseDomain = 'mydomain.com';
  let actualUniverseDomain: string | undefined;
  // mocks sql admin fetcher to check that the custom
  // universeDomain is correctly passed into it
  const {Connector} = t.mockRequire('../src/connector', {
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        constructor({universeDomain}: SQLAdminFetcherOptions) {
          actualUniverseDomain = universeDomain;
        }
      },
    },
  });

  new Connector({universeDomain: expectedUniverseDomain});

  t.same(actualUniverseDomain, expectedUniverseDomain);
});

t.test('Connector, custom userAgent', async t => {
  const expectedUserAgent = 'custom-agent';
  let actualUserAgent: string | undefined;
  // mocks sql admin fetcher to check that the custom
  // userAgent is correctly passed into it
  const {Connector} = t.mockRequire('../src/connector', {
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        constructor({userAgent}: SQLAdminFetcherOptions) {
          actualUserAgent = userAgent;
        }
      },
    },
  });

  new Connector({userAgent: expectedUserAgent});

  t.same(actualUserAgent, expectedUserAgent);
});

function createDeferred<T = void>() {
  let resolve!: (val: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return {promise, resolve};
}

function setupConnectorModule(t) {
  setupCredentials(t);
  const response = {
    instancesCreated: 0,
    resolveTxtResponse: 'project:region1:instance',
    resolveAResponse: ['127.0.0.1'],
    dialedSockets: [] as Array<{instanceId: string; host: string}>,
    createdSockets: [] as EventEmitter[],
    metadataGate: null as Promise<void> | null,
    onMetadataStart: null as (() => void) | null,
    txtGate: null as Promise<void> | null,
    onTxtStart: null as (() => void) | null,
    metadataError: null as Error | null,
    Connector: null,
  };
  // mocks sql admin fetcher and generateKeys modules
  // so that they can return a deterministic result
  const {Connector} = t.mockRequire('../src/connector', {
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        async getInstanceMetadata(info: {instanceId?: string}) {
          response.onMetadataStart?.();
          if (response.metadataGate) {
            await response.metadataGate;
          }
          if (response.metadataError) {
            throw response.metadataError;
          }
          return {
            ipAddresses: {
              public:
                info?.instanceId === 'instance2' ? '127.0.0.2' : '127.0.0.1',
            },
            serverCaCert: {
              cert: CA_CERT,
              expirationTime: '2033-01-06T10:00:00.232Z',
            },
          };
        }
        getEphemeralCertificate() {
          return Promise.resolve({
            cert: CLIENT_CERT,
            expirationTime: '2033-01-06T10:00:00.232Z',
          });
        }
      },
    },
    '../src/socket': {
      ...t.mockRequire('../src/socket', {}),
      getSocket(opts: {instanceInfo: {instanceId: string}; host: string}) {
        response.dialedSockets.push({
          instanceId: opts.instanceInfo.instanceId,
          host: opts.host,
        });
        const sock = Object.assign(new EventEmitter(), {
          destroyed: false,
          destroy() {
            this.destroyed = true;
            this.emit('close');
          },
          setKeepAlive() {
            return this;
          },
          setNoDelay() {
            return this;
          },
          connect() {
            return this;
          },
        });
        response.createdSockets.push(sock);
        return sock;
      },
    },
    '../src/cloud-sql-instance': t.mockRequire('../src/cloud-sql-instance', {
      '../src/crypto': {
        generateKeys: async () => ({
          publicKey: '-----BEGIN PUBLIC KEY-----',
          privateKey: CLIENT_KEY,
        }),
      },
      '../src/dns-lookup': {
        async resolveTxtRecord(): Promise<string[]> {
          response.onTxtStart?.();
          if (response.txtGate) {
            await response.txtGate;
          }
          return [response.resolveTxtResponse];
        },
        async resolveCnameRecord(): Promise<string> {
          throw Object.assign(new Error('CNAME not mocked'), {code: 'ENODATA'});
        },
        async resolveARecord(): Promise<string[]> {
          return response.resolveAResponse;
        },
      },
    }),
    '../src/dns-lookup': {
      async resolveTxtRecord(): Promise<string[]> {
        response.onTxtStart?.();
        if (response.txtGate) {
          await response.txtGate;
        }
        return [response.resolveTxtResponse];
      },
      async resolveCnameRecord(): Promise<string> {
        throw Object.assign(new Error('CNAME not mocked'), {code: 'ENODATA'});
      },
      async resolveARecord(): Promise<string[]> {
        return response.resolveAResponse;
      },
    },
  });
  response.Connector = Connector;

  return response;
}

t.test('Connector by domain resolves and creates instance', async t => {
  const th = setupConnectorModule(t);
  const connector = new th.Connector();
  t.after(() => {
    connector.close();
  });

  // Get options twice
  await connector.getOptions({
    ipType: 'PUBLIC',
    authType: 'PASSWORD',
    domainName: 'db.example.com',
  });

  await connector.getOptions({
    ipType: 'PUBLIC',
    authType: 'PASSWORD',
    domainName: 'db.example.com',
  });

  // Ensure there is only one entry.
  t.same(connector.instances.size, 1);
  const oldInstance = connector.instances.get(
    'db.example.com-PASSWORD-PUBLIC'
  ).instance;
  t.same(oldInstance.instanceInfo.domainName, 'db.example.com');
  t.same(oldInstance.instanceInfo.instanceId, 'instance');
});

t.test(
  'Connector by domain resolves new instance after domain changes',
  async t => {
    const th = setupConnectorModule(t);
    const connector = new th.Connector();
    t.after(() => {
      connector.close();
    });

    // Get options loads the instance
    await connector.getOptions({
      ipType: 'PUBLIC',
      authType: 'PASSWORD',
      domainName: 'db.example.com',
    });

    // Ensure there is only one entry.
    t.same(connector.instances.size, 1);
    const oldInstance = connector.instances.get(
      'db.example.com-PASSWORD-PUBLIC'
    ).instance;
    t.same(oldInstance.instanceInfo.domainName, 'db.example.com');
    t.same(oldInstance.instanceInfo.instanceId, 'instance');

    // getOptions after DNS response changes closes the old instance
    // and loads a new one.
    th.resolveTxtResponse = 'project:region2:instance2';
    await connector.getOptions({
      ipType: 'PUBLIC',
      authType: 'PASSWORD',
      domainName: 'db.example.com',
    });
    t.same(connector.instances.size, 1);
    const newInstance = connector.instances.get(
      'db.example.com-PASSWORD-PUBLIC'
    ).instance;
    t.same(newInstance.instanceInfo.domainName, 'db.example.com');
    t.same(newInstance.instanceInfo.instanceId, 'instance2');
    t.same(oldInstance.isClosed(), true, 'old instance is closed');

    connector.close();
  }
);

t.test(
  'Connector checks if name changes in background and closes connector',
  async t => {
    const th = setupConnectorModule(t);
    const connector = new th.Connector();
    t.after(() => {
      connector.close();
    });

    // Get options loads the instance
    await connector.getOptions({
      ipType: 'PUBLIC',
      authType: 'PASSWORD',
      domainName: 'db.example.com',
      failoverPeriod: 10, // 10ms for testing
    });

    // Ensure there is only one entry.
    t.same(connector.instances.size, 1);
    const oldInstance = connector.instances.get(
      'db.example.com-PASSWORD-PUBLIC'
    ).instance;
    t.same(oldInstance.instanceInfo.domainName, 'db.example.com');
    t.same(oldInstance.instanceInfo.instanceId, 'instance');

    // add a mock socket to the old instance
    const mockSocket = {
      destroyed: false,
      once() {},
      destroy() {
        this.destroyed = true;
      },
    };
    oldInstance.addSocket(mockSocket);

    // getOptions after DNS response changes closes the old instance
    // and loads a new one.
    th.resolveTxtResponse = 'project:region2:instance2';
    await new Promise(res => {
      setTimeout(res, 50);
    });

    t.same(oldInstance.isClosed(), true, 'old instance is closed');
    t.same(mockSocket.destroyed, true, 'old instance closed its sockets');

    const newEntry = connector.instances.get('db.example.com-PASSWORD-PUBLIC');
    const newInstance = await newEntry.promise;
    t.same(
      newInstance.instanceInfo.instanceId,
      'instance2',
      'cache entry should be replaced with new primary'
    );
    t.same(newInstance.isClosed(), false, 'new instance should be open');
  }
);

t.test(
  'Connector stream() reconnects to new primary after DNS failover without calling getOptions again',
  async t => {
    const th = setupConnectorModule(t);
    const connector = new th.Connector();
    t.after(() => {
      connector.close();
    });

    const driverOpts = await connector.getOptions({
      ipType: 'PUBLIC',
      authType: 'PASSWORD',
      instanceConnectionName: 'write.cluster.global.sql-psc.goog',
      failoverPeriod: 60000,
    });
    const key = 'write.cluster.global.sql-psc.goog-PASSWORD-PUBLIC';

    // Initial connection uses instance1
    driverOpts.stream();
    t.same(th.dialedSockets.length, 1);
    t.same(th.dialedSockets[0].instanceId, 'instance');
    t.same(th.dialedSockets[0].host, '127.0.0.1');

    // Simulate DNS failover to instance2 and trigger domain check deterministically
    th.resolveTxtResponse = 'project:region2:instance2';
    th.resolveAResponse = ['127.0.0.2'];
    await connector.instances.get(key).instance.checkDomainChanged();
    await connector.instances.get(key).promise;

    // Existing stream() closure must dial instance2 without re-calling getOptions()
    driverOpts.stream();
    t.same(th.dialedSockets.length, 2);
    t.same(th.dialedSockets[1].instanceId, 'instance2');
    t.same(th.dialedSockets[1].host, '127.0.0.2');
  }
);

t.test(
  'Connector socket error triggers immediate domain failover check without waiting for failoverPeriod',
  async t => {
    const th = setupConnectorModule(t);
    const connector = new th.Connector();
    t.after(() => {
      connector.close();
    });

    const driverOpts = await connector.getOptions({
      ipType: 'PUBLIC',
      authType: 'PASSWORD',
      domainName: 'db.example.com',
      failoverPeriod: 60000,
    });
    const key = 'db.example.com-PASSWORD-PUBLIC';

    driverOpts.stream();
    t.same(th.dialedSockets[0].instanceId, 'instance');

    const reloadStarted = createDeferred();
    th.onMetadataStart = () => reloadStarted.resolve();

    // DNS flips and active socket errors
    th.resolveTxtResponse = 'project:region2:instance2';
    th.resolveAResponse = ['127.0.0.2'];
    th.createdSockets[0].emit('error', new Error('ECONNRESET'));

    await reloadStarted.promise;
    await connector.instances.get(key).promise;

    driverOpts.stream();
    t.same(th.dialedSockets.length, 2);
    t.same(th.dialedSockets[1].instanceId, 'instance2');
    t.same(th.dialedSockets[1].host, '127.0.0.2');
  }
);

t.test(
  'Connector stream() handles pending reload, transient error, deleted entry, pg.Pool, and tedious without uncaught errors',
  async t => {
    const {Pool} = require('pg');
    const th = setupConnectorModule(t);
    const connector = new th.Connector();
    t.after(() => {
      connector.close();
    });

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    t.after(() => process.off('uncaughtException', onUncaught));

    const driverOpts = await connector.getOptions({
      ipType: 'PUBLIC',
      authType: 'PASSWORD',
      domainName: 'db.example.com',
      failoverPeriod: 60000,
    });
    const key = 'db.example.com-PASSWORD-PUBLIC';

    // Gate reload metadata deterministically so entry stays pending
    const reloadGate = createDeferred();
    const reloadStarted = createDeferred();
    th.metadataGate = reloadGate.promise;
    th.onMetadataStart = () => reloadStarted.resolve();
    th.metadataError = new Error('transient admin api failure');
    th.resolveTxtResponse = 'project:region2:instance2';
    th.resolveAResponse = ['127.0.0.2'];

    await connector.instances.get(key).instance.checkDomainChanged();
    await reloadStarted.promise;

    // 1. Concurrent pg.Pool queries during pending reload must not throw synchronously
    const pool = new Pool({max: 1, stream: driverOpts.stream});
    const [pgErr1, pgErr2] = await Promise.all([
      pool.query('SELECT 1').catch((e: Error) => e),
      pool.query('SELECT 1').catch((e: Error) => e),
    ]);
    await pool.end();
    t.match(pgErr1.message, /Refreshing connection info/);
    t.match(pgErr2.message, /Refreshing connection info/);

    // 2. Async connector() called from a macrotask (as tedious does) must
    // receive the error after await, and a caller that never attaches 'error'
    // must not crash the process with an uncaught exception.
    const asyncConnector = async () => driverOpts.stream();
    const tediousErr = await new Promise<Error>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for async connector error')),
        1000
      );
      setImmediate(async () => {
        const tediousSock = await asyncConnector();
        tediousSock.once('error', (err: Error) => {
          clearTimeout(timer);
          resolve(err);
        });
      });
    });
    t.match(tediousErr.message, /Refreshing connection info/);

    driverOpts.stream();
    await new Promise<void>(res => setImmediate(() => setImmediate(res)));

    // Release gate so first reload fails transiently
    reloadGate.resolve();
    await connector.instances.get(key).promise.catch(() => {});

    // 3. Another getOptions() deletes the errored entry; existing stream() must self-heal
    await t.rejects(
      connector.getOptions({
        ipType: 'PUBLIC',
        authType: 'PASSWORD',
        domainName: 'db.example.com',
        failoverPeriod: 60000,
      }),
      /transient admin api failure/
    );
    t.equal(connector.instances.get(key), undefined, 'errored entry deleted');

    th.metadataError = null;
    th.metadataGate = null;
    const selfHealSock = driverOpts.stream();
    const selfHealErr = await new Promise<Error>(resolve => {
      selfHealSock.once('error', resolve);
    });
    t.match(selfHealErr.message, /Refreshing connection info/);

    // Await replacement load and verify stream() dials instance2
    await connector.instances.get(key).promise;
    driverOpts.stream();
    t.same(th.dialedSockets.length, 1);
    t.same(th.dialedSockets[0].instanceId, 'instance2');
    t.same(th.dialedSockets[0].host, '127.0.0.2');
    t.equal(uncaught.length, 0, 'no uncaught exceptions during failover');
  }
);

t.test(
  'Connector close() during in-flight domain check prevents spawning replacement instance',
  async t => {
    const th = setupConnectorModule(t);
    const connector = new th.Connector();

    const driverOpts = await connector.getOptions({
      ipType: 'PUBLIC',
      authType: 'PASSWORD',
      domainName: 'db.example.com',
      failoverPeriod: 60000,
    });
    const key = 'db.example.com-PASSWORD-PUBLIC';
    const oldEntry = connector.instances.get(key);

    // Pause checkDomainChanged mid-DNS-lookup, then close connector before DNS resolves
    const txtGate = createDeferred();
    const txtStarted = createDeferred();
    th.txtGate = txtGate.promise;
    th.onTxtStart = () => txtStarted.resolve();
    th.resolveTxtResponse = 'project:region2:instance2';

    const checkPromise = oldEntry.instance.checkDomainChanged();
    await txtStarted.promise;

    // Trigger close() while checkDomainChanged is suspended on DNS
    connector.close();
    txtGate.resolve();
    await checkPromise;

    t.equal(
      connector.instances.get(key),
      oldEntry,
      'closed connector must not replace cache entry'
    );
    t.equal(oldEntry.instance.isClosed(), true);
    const closedSockErr = await new Promise<Error & {code?: string}>(
      resolve => {
        driverOpts.stream().once('error', resolve);
      }
    );
    t.equal(closedSockErr.code, 'ERRCLOSED');
    await t.rejects(
      connector.getOptions({
        ipType: 'PUBLIC',
        authType: 'PASSWORD',
        domainName: 'db.example.com',
      }),
      {code: 'ERRCLOSED'}
    );
  }
);

t.test(
  'Connector SQL_DATA with domainName does not throw or leak tunnel socket while reload is pending',
  async t => {
    setupCredentials(t);
    const reloadGate = createDeferred();
    const reloadStarted = createDeferred();
    let txtResponse = 'my-project:us-east1:instance1';
    let metadataCalls = 0;

    const mockDns = {
      async resolveTxtRecord(): Promise<string[]> {
        return [txtResponse];
      },
      async resolveCnameRecord(): Promise<string> {
        throw Object.assign(new Error('no cname'), {code: 'ENODATA'});
      },
    };

    const {Connector} = t.mockRequire('../src/connector', {
      '../src/dns-lookup': mockDns,
      '../src/cloud-sql-instance': t.mockRequire('../src/cloud-sql-instance', {
        '../src/dns-lookup': mockDns,
      }),
      '../src/sqladmin-fetcher': {
        SQLAdminFetcher: class {
          async getInstanceMetadata() {
            metadataCalls++;
            if (metadataCalls >= 3) {
              reloadStarted.resolve();
              await reloadGate.promise;
            }
            return {
              ipAddresses: {},
              serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
              dnsName: 'write.cluster.global.sql-psc.goog',
              dnsNames: ['write.cluster.global.sql-psc.goog'],
            };
          }
        },
      },
      '../src/sql-data-client': {
        SqlDataClient: class {
          start() {
            return Promise.resolve(54321);
          }
          connect() {
            return Object.assign(new EventEmitter(), {
              setKeepAlive() {
                return this;
              },
              destroy() {},
            });
          }
          close() {
            return Promise.resolve();
          }
        },
      },
    });

    const connector = new Connector();
    t.after(() => {
      reloadGate.resolve();
      connector.close();
    });

    const opts = await connector.getOptions({
      ipType: IpAddressTypes.SQL_DATA,
      authType: AuthTypes.PASSWORD,
      domainName: 'write.cluster.global.sql-psc.goog',
      failoverPeriod: 60000,
    });
    const key = 'write.cluster.global.sql-psc.goog-PASSWORD-SQL_DATA';

    txtResponse = 'my-project:us-west1:instance2';
    await connector.instances.get(key).instance.checkDomainChanged();
    await reloadStarted.promise;

    // Must not throw ENOINSTANCEINFO synchronously while replacement is pending
    t.doesNotThrow(() => {
      opts.stream();
    }, 'SQL_DATA stream() should not throw synchronously while domain entry reloads');
  }
);

t.test('Connector startLocalProxy manages and cleans up sockets', async t => {
  setupCredentials(t);

  class MockSocket extends EventEmitter {
    destroyed = false;
    pipedTo: unknown = null;
    pipe(dest: unknown) {
      this.pipedTo = dest;
      return dest;
    }
    destroy() {
      this.destroyed = true;
      this.emit('close');
      return this;
    }
  }

  let serverListenOptions: unknown = null;
  let serverClosed = false;
  let mockServer: EventEmitter & {listen: Function; close: Function};

  const {Connector} = t.mockRequire('../src/connector', {
    'node:net': {
      createServer() {
        mockServer = Object.assign(new EventEmitter(), {
          listen(opts: unknown, cb: Function) {
            serverListenOptions = opts;
            if (cb) cb();
          },
          close(cb?: Function) {
            serverClosed = true;
            mockServer.emit('close');
            if (cb) cb();
          },
        });
        return mockServer;
      },
    },
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        getInstanceMetadata() {
          return Promise.resolve({
            ipAddresses: {
              public: '127.0.0.1',
            },
            serverCaCert: {
              cert: CA_CERT,
              expirationTime: '2033-01-06T10:00:00.232Z',
            },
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
  });

  interface ConnectorWithInternals {
    localProxies: Set<unknown>;
    sockets: Set<unknown>;
    startLocalProxy(opts: unknown): Promise<void>;
    close(): void;
    getOptions: (opts: unknown) => Promise<{stream: () => unknown}>;
  }

  const connector = new Connector() as unknown as ConnectorWithInternals;
  const mockStreamSockets: MockSocket[] = [];

  // Mock getOptions to return mock stream sockets
  connector.getOptions = async () => {
    return {
      stream() {
        const s = new MockSocket();
        mockStreamSockets.push(s);
        return s;
      },
    };
  };

  await connector.startLocalProxy({
    ipType: 'PUBLIC',
    instanceConnectionName: 'my-project:us-east1:my-instance',
    listenOptions: {path: '/tmp/test.sock'},
  });

  t.same(
    serverListenOptions,
    {path: '/tmp/test.sock', readableAll: undefined, writableAll: undefined},
    'server should listen with options'
  );
  t.equal(
    connector.localProxies.size,
    1,
    'server should be tracked in localProxies'
  );

  // Simulate a client connecting
  const clientSocket1 = new MockSocket();
  mockServer.emit('connection', clientSocket1);

  t.equal(mockStreamSockets.length, 1, 'stream() should have been called');
  const streamSocket1 = mockStreamSockets[0];

  t.equal(
    clientSocket1.pipedTo,
    streamSocket1,
    'client socket piped to stream socket'
  );
  t.equal(
    streamSocket1.pipedTo,
    clientSocket1,
    'stream socket piped to client socket'
  );
  t.equal(connector.sockets.size, 2, 'both client and stream sockets tracked');

  // Emit close on stream socket
  streamSocket1.emit('close');
  t.equal(connector.sockets.size, 1, 'stream socket removed on close');
  t.ok(connector.sockets.has(clientSocket1), 'client socket still tracked');

  // Emit close on client socket
  clientSocket1.emit('close');
  t.equal(connector.sockets.size, 0, 'client socket removed on close');

  // Simulate a connection whose upstream stream socket emits an error
  const clientSocketErr = new MockSocket();
  mockServer.emit('connection', clientSocketErr);
  t.equal(connector.sockets.size, 2, 'error test connection pair tracked');
  const streamSocketErr = mockStreamSockets[1];
  streamSocketErr.emit('error', new Error('upstream refresh error'));
  t.equal(
    clientSocketErr.destroyed,
    true,
    'client socket destroyed when upstream stream socket errors'
  );
  streamSocketErr.emit('close');
  t.equal(connector.sockets.size, 0, 'errored pair cleaned up');

  // Simulate another connection
  const clientSocket2 = new MockSocket();
  mockServer.emit('connection', clientSocket2);
  t.equal(connector.sockets.size, 2, 'second connection pair tracked');

  // Close connector
  connector.close();
  t.equal(serverClosed, true, 'server should be closed');
  t.equal(
    connector.localProxies.size,
    0,
    'server removed from localProxies on close'
  );
  t.equal(clientSocket2.destroyed, true, 'remaining client socket destroyed');
  t.equal(
    mockStreamSockets[2].destroyed,
    true,
    'remaining stream socket destroyed'
  );
});

t.test(
  'Connector getOptions with SQL_DATA does not mutate caller options',
  async t => {
    setupCredentials(t);
    const {Connector} = t.mockRequire('../src/connector', {
      '../src/sqladmin-fetcher': {
        SQLAdminFetcher: class {
          getInstanceMetadata() {
            return Promise.resolve({
              ipAddresses: {
                public: '127.0.0.1',
              },
              serverCaCert: {
                cert: CA_CERT,
                expirationTime: '2033-01-06T10:00:00.232Z',
              },
            });
          }
        },
      },
      '../src/sql-data-client': {
        SqlDataClient: class {
          start() {
            return Promise.resolve(54321);
          }
          close() {
            return Promise.resolve();
          }
        },
      },
    });

    const connector = new Connector();
    const inputOpts = {
      ipType: IpAddressTypes.SQL_DATA,
      instanceConnectionName: 'my-project:us-east1:my-instance',
    };

    const opts = await connector.getOptions(inputOpts);
    t.same(typeof opts.stream, 'function', 'should return stream function');
    t.same(
      inputOpts.ipType,
      IpAddressTypes.SQL_DATA,
      'should not mutate inputOpts.ipType'
    );

    connector.close();
  }
);

t.test(
  'Connector getOptions with SQL_DATA streams through SqlDataClient.connect',
  async t => {
    setupCredentials(t);
    const tunnelSocket = new Socket();
    const {Connector} = t.mockRequire('../src/connector', {
      '../src/sqladmin-fetcher': {
        SQLAdminFetcher: class {},
      },
      '../src/sql-data-client': {
        SqlDataClient: class {
          start() {
            return Promise.resolve(54321);
          }
          connect() {
            return tunnelSocket;
          }
          close() {
            return Promise.resolve();
          }
        },
      },
    });

    const connector = new Connector();
    const opts = await connector.getOptions({
      ipType: IpAddressTypes.SQL_DATA,
      instanceConnectionName: 'my-project:us-east1:my-instance',
    });
    const socket = opts.stream();
    t.equal(
      socket,
      tunnelSocket,
      'should return the authenticated socket from SqlDataClient.connect'
    );

    socket.destroy();
    connector.close();
  }
);

t.test(
  'Connector getOptions fallback selects private IP when public is not available',
  async t => {
    setupCredentials(t);
    let metadataCalls = 0;
    let capturedFallbackOpts: SqlDataClientOptions | undefined;
    const {Connector} = t.mockRequire('../src/connector', {
      '../src/sqladmin-fetcher': {
        SQLAdminFetcher: class {
          getInstanceMetadata() {
            metadataCalls++;
            return Promise.resolve({
              ipAddresses: {
                private: '10.0.0.1',
              },
              serverCaCert: {
                cert: CA_CERT,
                expirationTime: '2033-01-06T10:00:00.232Z',
              },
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
      '../src/sql-data-client': {
        SqlDataClient: class {
          private readonly opts: SqlDataClientOptions;
          constructor(opts: SqlDataClientOptions) {
            this.opts = opts;
            capturedFallbackOpts = opts;
          }
          start() {
            return Promise.resolve(54321);
          }
          close() {
            return Promise.resolve();
          }
        },
      },
    });

    const connector = new Connector();
    await connector.getOptions({
      ipType: IpAddressTypes.SQL_DATA,
      instanceConnectionName: 'my-project:us-east1:my-instance',
      sqlDataKeepAliveTimeMs: 45000,
      sqlDataKeepAliveTimeoutMs: 15000,
    });

    t.equal(metadataCalls, 0, 'should not call Admin API before fallback');
    t.same(
      capturedFallbackOpts?.keepAliveTimeMs,
      45000,
      'should pass keepAliveTimeMs'
    );
    t.same(
      capturedFallbackOpts?.keepAliveTimeoutMs,
      15000,
      'should pass keepAliveTimeoutMs'
    );

    // Invoke getDirectSocket to test fallback resolution
    const directSocket = await capturedFallbackOpts?.getDirectSocket?.();
    t.ok(directSocket, 'should return direct TLS socket');
    t.ok(metadataCalls > 0, 'should call Admin API on fallback');
    directSocket?.destroy();

    connector.close();
  }
);

t.test(
  'Connector getOptions fallback prefers PRIVATE over PSC and PUBLIC',
  async t => {
    setupCredentials(t);
    let capturedFallbackOpts: SqlDataClientOptions | undefined;
    const {Connector} = t.mockRequire('../src/connector', {
      '../src/sqladmin-fetcher': {
        SQLAdminFetcher: class {
          getInstanceMetadata() {
            return Promise.resolve({
              ipAddresses: {
                public: '127.0.0.1',
                private: '10.0.0.1',
                psc: 'abcde.12345.us-central1.sql.goog',
              },
              serverCaCert: {
                cert: CA_CERT,
                expirationTime: '2033-01-06T10:00:00.232Z',
              },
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
      '../src/sql-data-client': {
        SqlDataClient: class {
          constructor(opts: SqlDataClientOptions) {
            capturedFallbackOpts = opts;
          }
          start() {
            return Promise.resolve(54321);
          }
          close() {
            return Promise.resolve();
          }
        },
      },
    });

    const connector = new Connector();
    await connector.getOptions({
      ipType: IpAddressTypes.SQL_DATA,
      instanceConnectionName: 'my-project:us-east1:my-instance',
    });

    // Invoke getDirectSocket and verify fallback IP is PRIVATE
    const directSocket = await capturedFallbackOpts?.getDirectSocket?.();
    t.ok(directSocket, 'should return direct TLS socket');
    directSocket?.destroy();
    t.same(
      connector['sqlDataFallbackIpTypes'].get(
        'my-project:us-east1:my-instance'
      ),
      IpAddressTypes.PRIVATE,
      'should select PRIVATE as highest fallback priority'
    );

    connector.close();
  }
);

t.test(
  'Connector getOptions fallback prefers PSC over PUBLIC when PRIVATE is missing',
  async t => {
    setupCredentials(t);
    let capturedFallbackOpts: SqlDataClientOptions | undefined;
    const {Connector} = t.mockRequire('../src/connector', {
      '../src/sqladmin-fetcher': {
        SQLAdminFetcher: class {
          getInstanceMetadata() {
            return Promise.resolve({
              ipAddresses: {
                public: '127.0.0.1',
                psc: 'abcde.12345.us-central1.sql.goog',
              },
              serverCaCert: {
                cert: CA_CERT,
                expirationTime: '2033-01-06T10:00:00.232Z',
              },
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
      '../src/sql-data-client': {
        SqlDataClient: class {
          constructor(opts: SqlDataClientOptions) {
            capturedFallbackOpts = opts;
          }
          start() {
            return Promise.resolve(54321);
          }
          close() {
            return Promise.resolve();
          }
        },
      },
    });

    const connector = new Connector();
    await connector.getOptions({
      ipType: IpAddressTypes.SQL_DATA,
      instanceConnectionName: 'my-project:us-east1:my-instance',
    });

    // Invoke getDirectSocket and verify fallback IP is PSC
    const directSocket = await capturedFallbackOpts?.getDirectSocket?.();
    t.ok(directSocket, 'should return direct TLS socket');
    directSocket?.destroy();
    t.same(
      connector['sqlDataFallbackIpTypes'].get(
        'my-project:us-east1:my-instance'
      ),
      IpAddressTypes.PSC,
      'should select PSC over PUBLIC when PRIVATE is missing'
    );

    connector.close();
  }
);

t.test('cooldownBackoff calculates expected backoff with jitter', async t => {
  const base = 500; // 500ms

  // Attempt 1: exp in [0, 1) -> 500 * [1, 1.618) = [500, 809]
  for (let i = 0; i < 20; i++) {
    const b1 = cooldownBackoff(base, 1);
    t.ok(
      b1 >= 500 && b1 <= 809,
      `attempt 1 backoff ${b1} should be in [500, 809]`
    );
  }

  // Attempt 2: exp in [1, 2) -> 500 * [1.618, 2.618) = [809, 1309]
  for (let i = 0; i < 20; i++) {
    const b2 = cooldownBackoff(base, 2);
    t.ok(
      b2 >= 809 && b2 <= 1309,
      `attempt 2 backoff ${b2} should be in [809, 1309]`
    );
  }

  // Attempt 3: exp in [2, 3) -> 500 * [2.618, 4.236) = [1309, 2118]
  for (let i = 0; i < 20; i++) {
    const b3 = cooldownBackoff(base, 3);
    t.ok(
      b3 >= 1309 && b3 <= 2118,
      `attempt 3 backoff ${b3} should be in [1309, 2118]`
    );
  }
});

t.test('Connector handles ResourceExhausted cooldown and reset', async t => {
  setupCredentials(t);
  let capturedOpts: SqlDataClientOptions | undefined;
  const {Connector} = t.mockRequire('../src/connector', {
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        getInstanceMetadata() {
          return Promise.resolve({
            ipAddresses: {
              public: '127.0.0.1',
            },
            serverCaCert: {
              cert: CA_CERT,
              expirationTime: '2033-01-06T10:00:00.232Z',
            },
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
    '../src/sql-data-client': {
      SqlDataClient: class {
        constructor(opts: SqlDataClientOptions) {
          capturedOpts = opts;
        }
        start() {
          return Promise.resolve(54321);
        }
        connect() {
          return new Socket();
        }
        close() {
          return Promise.resolve();
        }
      },
    },
  });

  const cooldownPeriod = 500; // 500ms
  const connector = new Connector({
    resourceExhaustedCooldownPeriod: cooldownPeriod,
  });

  const driverOptions = await connector.getOptions({
    ipType: IpAddressTypes.SQL_DATA,
    instanceConnectionName: 'my-project:us-east1:my-instance',
  });

  t.ok(capturedOpts, 'SqlDataClientOptions should be captured');

  // 1. Initial State: no cooldown
  // Calling stream() should succeed (connects to tunnel)
  const sock1 = driverOptions.stream();
  t.ok(sock1, 'stream should return socket');
  sock1.destroy();

  // 2. First failure (ResourceExhausted)
  const dummyErr = new Error('Resource busy');
  capturedOpts?.onResourceExhausted?.(dummyErr);

  // 3. Second call during active cooldown should fail immediately
  await t.rejects(
    async () => {
      await connector.getOptions({
        ipType: IpAddressTypes.SQL_DATA,
        instanceConnectionName: 'my-project:us-east1:my-instance',
      });
    },
    {
      name: 'CloudSQLConnectorError',
      code: 'ERESOURCEEXHAUSTED',
    },
    'getOptions should throw ERESOURCEEXHAUSTED during cooldown'
  );

  t.throws(
    () => {
      driverOptions.stream();
    },
    {
      name: 'CloudSQLConnectorError',
      code: 'ERESOURCEEXHAUSTED',
    },
    'stream should throw ERESOURCEEXHAUSTED during cooldown'
  );

  // Wait for first cooldown to expire (~500ms to 809ms)
  await new Promise(resolve => setTimeout(resolve, 900));

  // Now getOptions and stream() should succeed again
  const driverOptions2 = await connector.getOptions({
    ipType: IpAddressTypes.SQL_DATA,
    instanceConnectionName: 'my-project:us-east1:my-instance',
  });
  const sock2 = driverOptions2.stream();
  t.ok(sock2, 'stream should return socket after cooldown expires');
  sock2.destroy();

  // 4. Second failure increments backoff counter to 2
  capturedOpts?.onResourceExhausted?.(dummyErr);

  t.throws(
    () => {
      driverOptions2.stream();
    },
    {
      name: 'CloudSQLConnectorError',
      code: 'ERESOURCEEXHAUSTED',
    },
    'stream should throw ERESOURCEEXHAUSTED after second failure'
  );

  // Wait for second cooldown to expire (~809ms to 1309ms)
  await new Promise(resolve => setTimeout(resolve, 1400));

  // 5. Success resets backoff counter and clears cooldown
  capturedOpts?.onSuccess?.();

  const driverOptions3 = await connector.getOptions({
    ipType: IpAddressTypes.SQL_DATA,
    instanceConnectionName: 'my-project:us-east1:my-instance',
  });
  const sock3 = driverOptions3.stream();
  t.ok(sock3, 'stream should return socket after success reset');
  sock3.destroy();

  connector.close();
});

t.test(
  'Connector uses the configured universe domain for SQL Data',
  async t => {
    const cases: {
      name: string;
      connectorOpts: ConnectorOptions;
      env?: string;
      want: {servicePath: string; port: number; universeDomain: string};
    }[] = [
      {
        name: 'defaults to googleapis.com',
        connectorOpts: {},
        want: {
          servicePath: 'sqladmin.googleapis.com',
          port: 443,
          universeDomain: 'googleapis.com',
        },
      },
      {
        name: 'universeDomain option',
        connectorOpts: {universeDomain: 'my-universe.example'},
        want: {
          servicePath: 'sqladmin.my-universe.example',
          port: 443,
          universeDomain: 'my-universe.example',
        },
      },
      {
        name: 'GOOGLE_CLOUD_UNIVERSE_DOMAIN environment variable',
        connectorOpts: {},
        env: 'my-universe.example',
        want: {
          servicePath: 'sqladmin.my-universe.example',
          port: 443,
          universeDomain: 'my-universe.example',
        },
      },
      {
        name: 'universeDomain option overrides GOOGLE_CLOUD_UNIVERSE_DOMAIN',
        connectorOpts: {universeDomain: 'option-universe.example'},
        env: 'env-universe.example',
        want: {
          servicePath: 'sqladmin.option-universe.example',
          port: 443,
          universeDomain: 'option-universe.example',
        },
      },
      {
        name: 'explicit sqlDataEndpoint still wins',
        connectorOpts: {
          universeDomain: 'my-universe.example',
          sqlDataEndpoint: 'sql-data.example.com:8443',
        },
        want: {
          servicePath: 'sql-data.example.com',
          port: 8443,
          universeDomain: 'my-universe.example',
        },
      },
    ];

    for (const c of cases) {
      await t.test(c.name, async t => {
        setupCredentials(t);
        setUniverseDomainEnv(t, c.env);

        // Run the real SqlDataClient, but capture the options it passes to the
        // gRPC SqlDataServiceClient instead of opening a gRPC channel.
        let clientOptions: Record<string, unknown> | undefined;
        let onStream = () => {};
        const prevFactory = telemetryConfig.monitoringClientFactory;
        const prevMeta = telemetryConfig.metadataFetcher;
        telemetryConfig.monitoringClientFactory = () => {
          throw new Error('no Cloud Monitoring client in unit tests');
        };
        telemetryConfig.metadataFetcher = async () => undefined;
        t.teardown(() => {
          telemetryConfig.monitoringClientFactory = prevFactory;
          telemetryConfig.metadataFetcher = prevMeta;
        });

        const {Connector} = t.mockRequire('../src/connector', {
          '../src/sql-data-client': t.mockRequire('../src/sql-data-client', {
            '@google-cloud/sql': {
              v1beta4: {
                SqlDataServiceClient: class {
                  constructor(opts: Record<string, unknown>) {
                    clientOptions = opts;
                  }
                  async initialize() {}
                  streamSqlData() {
                    onStream();
                    return new Duplex({
                      objectMode: true,
                      read() {},
                      write(_chunk, _encoding, callback) {
                        callback();
                      },
                    });
                  }
                  async close() {}
                },
              },
            },
          }),
        });

        const connector = new Connector(c.connectorOpts);
        t.teardown(() => connector.close());
        const opts = await connector.getOptions({
          ipType: IpAddressTypes.SQL_DATA,
          instanceConnectionName: 'my-project:us-east1:my-instance',
        });
        const socket = opts.stream();
        t.teardown(() => socket.destroy());
        // Wait until the tunnel opens a stream for the connection.
        await new Promise<void>(resolve => {
          onStream = resolve;
          socket.on('error', () => {});
          socket.on('close', () => resolve());
        });

        t.strictSame(
          {
            servicePath: clientOptions?.servicePath,
            port: clientOptions?.port,
            universeDomain: clientOptions?.universeDomain,
          },
          c.want
        );
      });
    }
  }
);

t.test(
  'Connector SQL Data only uses credentials from the configured universe',
  async t => {
    const configs: {
      name: string;
      connectorOpts: ConnectorOptions;
      env?: string;
      universe: string;
      otherUniverse: string;
    }[] = [
      {
        name: 'default',
        connectorOpts: {},
        universe: 'googleapis.com',
        otherUniverse: 'my-universe.example',
      },
      {
        name: 'universeDomain option',
        connectorOpts: {universeDomain: 'my-universe.example'},
        universe: 'my-universe.example',
        otherUniverse: 'googleapis.com',
      },
      {
        name: 'GOOGLE_CLOUD_UNIVERSE_DOMAIN environment variable',
        connectorOpts: {},
        env: 'my-universe.example',
        universe: 'my-universe.example',
        otherUniverse: 'googleapis.com',
      },
    ];

    class UniverseAuthClient extends AuthClient {
      readonly universeDomain: string;
      constructor(universeDomain: string) {
        super();
        this.universeDomain = universeDomain;
      }
      async getAccessToken() {
        return {token: 'test-token', res: null};
      }
      async getRequestHeaders() {
        return new Headers({Authorization: 'Bearer test-token'});
      }
      async request(): Promise<never> {
        throw new Error('unexpected request');
      }
    }

    // The real gRPC client, with plaintext credentials for the loopback
    // endpoint while still running google-gax's universe domain validation.
    class LoopbackSqlDataServiceClient extends v1beta4.SqlDataServiceClient {
      constructor(
        opts: ConstructorParameters<typeof v1beta4.SqlDataServiceClient>[0]
      ) {
        super(opts);
        this._gaxGrpc._getCredentials = async () =>
          grpc.credentials.createInsecure();
      }
    }

    // Starts a connector whose SQL Data endpoint is a plain TCP server that
    // counts connection attempts.
    const setup = async (
      t: Tap.Test,
      connectorOpts: ConnectorOptions,
      credentialUniverse: string
    ) => {
      const endpoint = {connections: 0};
      const server = createServer(conn => {
        endpoint.connections++;
        conn.destroy();
      });
      await new Promise<void>(resolve => {
        server.listen(0, '127.0.0.1', resolve);
      });
      t.teardown(() => {
        server.close();
      });

      const prevFactory = telemetryConfig.monitoringClientFactory;
      const prevMeta = telemetryConfig.metadataFetcher;
      telemetryConfig.monitoringClientFactory = () => {
        throw new Error('no Cloud Monitoring client in unit tests');
      };
      telemetryConfig.metadataFetcher = async () => undefined;
      t.teardown(() => {
        telemetryConfig.monitoringClientFactory = prevFactory;
        telemetryConfig.metadataFetcher = prevMeta;
      });

      const {Connector} = t.mockRequire('../src/connector', {
        '../src/sql-data-client': t.mockRequire('../src/sql-data-client', {
          '@google-cloud/sql': {
            v1beta4: {SqlDataServiceClient: LoopbackSqlDataServiceClient},
          },
        }),
      });
      const connector = new Connector({
        ...connectorOpts,
        auth: new UniverseAuthClient(credentialUniverse),
        sqlDataEndpoint: `127.0.0.1:${(server.address() as AddressInfo).port}`,
      });
      t.teardown(() => connector.close());

      // Connects the way a driver does, sends some bytes and waits until the
      // connector closes the socket.
      const connect = async () => {
        const opts = await connector.getOptions({
          ipType: IpAddressTypes.SQL_DATA,
          instanceConnectionName: 'my-project:us-east1:my-instance',
        });
        const socket = opts.stream();
        await new Promise<void>(resolve => {
          socket.on('error', () => {});
          socket.on('close', () => resolve());
          socket.write(Buffer.from('hello'));
        });
      };
      return {endpoint, connect};
    };

    for (const config of configs) {
      await t.test(
        `connects with credentials from ${config.universe} (${config.name})`,
        async t => {
          setUniverseDomainEnv(t, config.env);
          const {endpoint, connect} = await setup(
            t,
            config.connectorOpts,
            config.universe
          );

          await connect();

          t.ok(endpoint.connections > 0, 'should connect to the endpoint');
        }
      );

      await t.test(
        `rejects credentials from ${config.otherUniverse} (${config.name})`,
        async t => {
          setUniverseDomainEnv(t, config.env);
          const {endpoint, connect} = await setup(
            t,
            config.connectorOpts,
            config.otherUniverse
          );

          await t.rejects(connect(), {
            message:
              /does not match the universe domain found in the credentials/,
          });

          t.equal(
            endpoint.connections,
            0,
            'should not connect to the endpoint'
          );
        }
      );
    }
  }
);

t.test(
  'Connector getOptions with SQL_DATA enforces domain authorization',
  async t => {
    setupCredentials(t);

    t.test('authorized domain succeeds and caches metadata', async t => {
      let metadataCalls = 0;
      let tunnelStarts = 0;
      const prevFactory = telemetryConfig.monitoringClientFactory;
      const prevMeta = telemetryConfig.metadataFetcher;
      telemetryConfig.monitoringClientFactory = () => {
        throw new Error('no Cloud Monitoring client in unit tests');
      };
      telemetryConfig.metadataFetcher = async () => undefined;
      t.teardown(() => {
        telemetryConfig.monitoringClientFactory = prevFactory;
        telemetryConfig.metadataFetcher = prevMeta;
      });

      const {Connector} = t.mockRequire('../src/connector', {
        '../src/parse-instance-connection-name': {
          resolveInstanceName: async () => ({
            projectId: 'my-project',
            regionId: 'us-east1',
            instanceId: 'my-instance',
            domainName: 'write.cluster.global.sql-psc.goog',
          }),
        },
        '../src/sqladmin-fetcher': {
          SQLAdminFetcher: class {
            getInstanceMetadata() {
              metadataCalls++;
              return Promise.resolve({
                ipAddresses: {},
                serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
                dnsName: 'write.cluster.global.sql-psc.goog',
                dnsNames: ['write.cluster.global.sql-psc.goog'],
              });
            }
          },
        },
        '../src/sql-data-client': {
          SqlDataClient: class {
            start() {
              tunnelStarts++;
              return Promise.resolve(54321);
            }
            close() {
              return Promise.resolve();
            }
          },
        },
      });

      const connector = new Connector();
      await connector.getOptions({
        ipType: IpAddressTypes.SQL_DATA,
        instanceConnectionName: 'write.cluster.global.sql-psc.goog',
      });
      await connector.getOptions({
        ipType: IpAddressTypes.SQL_DATA,
        instanceConnectionName: 'write.cluster.global.sql-psc.goog',
      });

      t.equal(metadataCalls, 1, 'should cache authorized domain metadata');
      t.equal(tunnelStarts, 2, 'should allow authorized SQL_DATA connections');
      connector.close();
    });

    t.test(
      'unauthorized domain is rejected before starting SqlDataClient',
      async t => {
        let tunnelStarts = 0;
        const prevFactory = telemetryConfig.monitoringClientFactory;
        const prevMeta = telemetryConfig.metadataFetcher;
        telemetryConfig.monitoringClientFactory = () => {
          throw new Error('no Cloud Monitoring client in unit tests');
        };
        telemetryConfig.metadataFetcher = async () => undefined;
        t.teardown(() => {
          telemetryConfig.monitoringClientFactory = prevFactory;
          telemetryConfig.metadataFetcher = prevMeta;
        });

        const {Connector} = t.mockRequire('../src/connector', {
          '../src/parse-instance-connection-name': {
            resolveInstanceName: async () => ({
              projectId: 'project-b',
              regionId: 'us-east1',
              instanceId: 'instance-b',
              domainName: 'write.cluster-a.global.sql-psc.goog',
            }),
          },
          '../src/sqladmin-fetcher': {
            SQLAdminFetcher: class {
              getInstanceMetadata() {
                return Promise.resolve({
                  ipAddresses: {},
                  serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
                  dnsName: 'instance-b.12345.us-east1.sql-psc.goog',
                  dnsNames: ['instance-b.12345.us-east1.sql-psc.goog'],
                });
              }
            },
          },
          '../src/sql-data-client': {
            SqlDataClient: class {
              start() {
                tunnelStarts++;
                return Promise.resolve(54321);
              }
              close() {
                return Promise.resolve();
              }
            },
          },
        });

        const connector = new Connector();
        await t.rejects(
          async () => {
            await connector.getOptions({
              ipType: IpAddressTypes.SQL_DATA,
              instanceConnectionName: 'write.cluster-a.global.sql-psc.goog',
            });
          },
          {
            name: 'CloudSQLConnectorError',
            code: 'EBADSQLADMINVERIFYCERT',
          },
          'should reject unauthorized domain before opening SQL_DATA tunnel'
        );
        t.equal(
          tunnelStarts,
          0,
          'should never start SqlDataClient for unauthorized domain'
        );
        connector.close();
      }
    );
  }
);

t.test(
  'Connector deduplicates CN fallback warnings per (normalized domain, instance)',
  async t => {
    setupCredentials(t);
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    t.teardown(() => {
      console.warn = origWarn;
    });

    const capturedCallbacks: Array<NonNullable<SocketOptions['onCnFallback']>> =
      [];
    const mockGetSocket = (opts: SocketOptions) => {
      if (opts.onCnFallback) {
        capturedCallbacks.push(opts.onCnFallback);
      }
      return {
        once: () => {},
        on: () => {},
        destroy: () => {},
      };
    };

    const mockParseInstanceConnectionName = {
      ...t.mockRequire('../src/parse-instance-connection-name', {}),
      resolveInstanceName: async (
        _icn: string | undefined,
        domainName: string | undefined
      ) => ({
        projectId: 'my-project',
        regionId: 'us-east1',
        instanceId: 'my-instance',
        domainName,
      }),
    };

    const {Connector} = t.mockRequire('../src/connector', {
      '../src/parse-instance-connection-name': mockParseInstanceConnectionName,
      '../src/sqladmin-fetcher': {
        SQLAdminFetcher: class {
          getInstanceMetadata() {
            return Promise.resolve({
              ipAddresses: {public: '127.0.0.1'},
              serverCaCert: {
                cert: CA_CERT,
                expirationTime: '2033-01-06T10:00:00.232Z',
              },
              serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
              dnsName: 'inst.us-east1.sql.goog',
              dnsNames: ['inst.us-east1.sql.goog'],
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
        '../src/parse-instance-connection-name':
          mockParseInstanceConnectionName,
        '../src/crypto': {
          generateKeys: async () => ({
            publicKey: '-----BEGIN PUBLIC KEY-----',
            privateKey: CLIENT_KEY,
          }),
        },
      }),
      '../src/socket': {
        ...t.mockRequire('../src/socket', {}),
        getSocket: mockGetSocket,
      },
    });

    const connector1 = new Connector();
    const opts1 = await connector1.getOptions({
      domainName: 'custom.example.com',
      ipType: IpAddressTypes.PUBLIC,
    });
    opts1.stream();

    t.equal(
      capturedCallbacks.length,
      1,
      'should pass onCnFallback to getSocket'
    );
    capturedCallbacks[0](
      'custom.example.com',
      'my-project:us-east1:my-instance'
    );
    capturedCallbacks[0](
      'CUSTOM.EXAMPLE.COM.',
      'my-project:us-east1:my-instance'
    );
    capturedCallbacks[0](
      'other.example.com',
      'my-project:us-east1:my-instance'
    );

    t.equal(
      warnings.length,
      2,
      'should deduplicate case/trailing-dot variants per Connector'
    );
    t.match(
      warnings[0],
      /Insecure DNS configuration for "custom\.example\.com"/
    );
    t.match(
      warnings[1],
      /Insecure DNS configuration for "other\.example\.com"/
    );

    // Separate Connector instance tracks its own deduplication set.
    const connector2 = new Connector();
    const opts2 = await connector2.getOptions({
      domainName: 'custom.example.com',
      ipType: IpAddressTypes.PUBLIC,
    });
    opts2.stream();
    capturedCallbacks[1](
      'custom.example.com',
      'my-project:us-east1:my-instance'
    );
    t.equal(
      warnings.length,
      3,
      'separate Connector instance should emit its own warning once'
    );

    connector1.close();
    connector2.close();
  }
);

t.test('Connector.close after a failed initial refresh', async t => {
  // mock the sql admin fetcher so that the instance refresh always fails
  const {Connector} = t.mockRequire('../src/connector', {
    '../src/sqladmin-fetcher': {
      SQLAdminFetcher: class {
        getInstanceMetadata() {
          return Promise.reject(new Error('instance is not running'));
        }
        getEphemeralCertificate() {
          return Promise.reject(new Error('instance is not running'));
        }
      },
    },
  });

  const rejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => rejections.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.teardown(() => process.off('unhandledRejection', onUnhandled));

  const connector = new Connector();
  await t.rejects(
    connector.getOptions({
      ipType: 'PUBLIC',
      instanceConnectionName: 'my-project:us-east1:my-instance',
    }),
    'should reject when the initial refresh fails'
  );

  connector.close();

  await new Promise(resolve => setTimeout(resolve, 50));

  t.equal(
    rejections.length,
    0,
    'should not raise an unhandled rejection when closing'
  );
});
