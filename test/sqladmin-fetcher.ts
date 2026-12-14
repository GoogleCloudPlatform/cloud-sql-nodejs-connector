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

import t from 'tap';
import {InstanceConnectionInfo} from '../src/instance-connection-info';
import {CLIENT_CERT} from './fixtures/certs';
import {AuthTypes} from '../src/auth-types';
import {setUniverseDomainEnv} from './fixtures/setup-universe-domain';
import {sqladmin_v1beta4} from '@googleapis/sqladmin';
import Schema$DnsNameMapping = sqladmin_v1beta4.Schema$DnsNameMapping;

// Mocks the @googleapis/sqladmin interface
interface SQLAdminOptions {
  rootUrl: string;
}
interface IpAddress {
  type?: string | null;
  ipAddress?: string | null;
}
interface SQLAdminClientGetResponse {
  customSubjectAlternativeNames?: string[] | null;
  dnsName?: string;
  dnsNames?: Schema$DnsNameMapping[] | null;
  ipAddresses?: IpAddress[];
  pscEnabled?: boolean;
  region?: string;
  serverCaCert?: {} | ReturnType<typeof serverCaCertResponse>;
  serverCaMode?: string;
}
interface SQLAdminClientGenerateEphemeralCertResponse {
  ephemeralCert: void | {cert?: string};
}
interface SQLAdminClientResolveResponse {
  connectionName?: string;
}
interface SQLAdminClient {
  get: ({
    requestBody,
  }: {
    requestBody?: unknown;
  }) => void | {data?: void | SQLAdminClientGetResponse};
  generateEphemeralCert: ({
    requestBody,
  }: {
    requestBody?: unknown;
  }) => void | {data?: void | SQLAdminClientGenerateEphemeralCertResponse};
  resolve: (params: {
    location: string;
    dnsName: string;
  }) => Promise<void | {data?: void | SQLAdminClientResolveResponse}>;
}
let sqlAdminOptions: SQLAdminOptions;
const sqlAdminClient: SQLAdminClient = {
  get() {},
  generateEphemeralCert() {},
  async resolve() {},
};

class Sqladmin {
  public connect;
  public context;
  constructor(opts: SQLAdminOptions) {
    this.connect = sqlAdminClient;
    this.context = {_options: opts};
    sqlAdminOptions = opts;
  }
}

const {SQLAdminFetcher} = t.mockRequire('../src/sqladmin-fetcher', {
  'google-auth-library': {
    GoogleAuth: class {},
  },
  '@googleapis/sqladmin': {
    sqladmin_v1beta4: {Sqladmin},
  },
});

const serverCaCertResponse = (instance: string) => ({
  kind: 'sql#sslCert',
  certSerialNumber: '0',
  cert: '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----',
  commonName:
    'C=US,O=Google\\, Inc,CN=Google Cloud SQL Server CA,dnQualifier=1234',
  sha1Fingerprint: '004fe8623f02cb953bb5addbd0309f3b8f136c00',
  instance,
  createTime: '2023-01-01T10:00:00.232Z',
  expirationTime: '2033-01-06T10:00:00.232Z',
});

const ephCertResponse = {
  cert: CLIENT_CERT,
};

const mockEmptySQLAdminGetInstanceMetadata = (): void => {
  sqlAdminClient.get = () => ({});
};

const mockSQLAdminGetInstanceMetadata = (
  instanceInfo: InstanceConnectionInfo,
  overrides?: SQLAdminClientGetResponse
): void => {
  const {regionId, instanceId} = instanceInfo;

  sqlAdminClient.get = () => ({
    data: {
      dnsNames: [
        {
          name: 'abcde.12345.us-central1.sql.goog',
          connectionType: 'PRIVATE_SERVICE_CONNECT',
          dnsScope: 'INSTANCE',
        },
      ],
      ipAddresses: [
        {
          type: 'PRIMARY',
          ipAddress: '0.0.0.0',
        },
        {
          type: 'PRIVATE',
          ipAddress: '10.0.0.1',
        },
        {
          type: 'OUTGOING',
          ipAddress: '0.0.0.1',
        },
      ],
      pscEnabled: true,
      region: regionId,
      serverCaCert: serverCaCertResponse(instanceId),
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      ...overrides,
    },
  });
};

const mockEmptySQLAdminGenerateEphemeralCert = (): void => {
  sqlAdminClient.generateEphemeralCert = () => ({});
};

const mockSQLAdminGenerateEphemeralCert = (
  instanceInfo: InstanceConnectionInfo,
  overrides?: SQLAdminClientGenerateEphemeralCertResponse
): void => {
  sqlAdminClient.generateEphemeralCert = () => ({
    data: {
      ephemeralCert: ephCertResponse,
      ...overrides,
    },
  });
};

t.afterEach(() => {
  sqlAdminClient.get = () => {};
  sqlAdminClient.generateEphemeralCert = () => {};
  sqlAdminClient.resolve = async () => {};
});

t.test('constructor loginAuth using GoogleAuth instance', async t => {
  class GoogleAuth {}
  const {SQLAdminFetcher} = t.mockRequire('../src/sqladmin-fetcher', {
    'google-auth-library': {
      GoogleAuth,
    },
    '@googleapis/sqladmin': {
      sqladmin_v1beta4: {Sqladmin},
    },
  });
  await t.test('should support GoogleAuth for `loginAuth`', async t => {
    const auth = new GoogleAuth();
    t.ok(new SQLAdminFetcher({loginAuth: auth}));
  });
});

t.test('constructor loginAuth using non-GoogleAuth instance', async t => {
  await t.test('should support `AuthClient` for `loginAuth`', async t => {
    const authClient = {};
    t.ok(new SQLAdminFetcher({loginAuth: authClient}));
  });
});

t.test('getInstanceMetadata', async t => {
  const instanceConnectionInfo: InstanceConnectionInfo = {
    projectId: 'my-project',
    regionId: 'us-east1',
    instanceId: 'my-instance',
  };
  mockSQLAdminGetInstanceMetadata(instanceConnectionInfo);

  const fetcher = new SQLAdminFetcher();
  const instanceMetadata = await fetcher.getInstanceMetadata(
    instanceConnectionInfo
  );
  t.same(
    instanceMetadata,
    {
      ipAddresses: {
        public: '0.0.0.0',
        private: '10.0.0.1',
        psc: 'abcde.12345.us-central1.sql.goog',
      },
      serverCaCert: {
        cert: '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----',
        expirationTime: '2033-01-06T10:00:00.232Z',
      },
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      dnsName: 'abcde.12345.us-central1.sql.goog',
      dnsNames: ['abcde.12345.us-central1.sql.goog'],
    },
    'should return expected instance metadata object'
  );
});

t.test(
  'getInstanceMetadata collects authoritative dnsNames including legacy and custom SANs',
  async t => {
    const instanceConnectionInfo: InstanceConnectionInfo = {
      projectId: 'my-project',
      regionId: 'us-east1',
      instanceId: 'my-instance',
    };
    mockSQLAdminGetInstanceMetadata(instanceConnectionInfo, {
      dnsName: 'legacy.us-central1.sql.goog.',
      dnsNames: [
        {
          name: 'abcde.12345.us-central1.sql.goog.',
          connectionType: 'PRIVATE_SERVICE_CONNECT',
          dnsScope: 'INSTANCE',
        },
        {
          name: 'write.12345.us-central1.sql-psc.goog.',
          connectionType: 'PRIVATE_SERVICE_CONNECT',
          dnsScope: 'CLUSTER',
        },
        {
          // Duplicate with different casing and no trailing dot
          name: 'ABCDE.12345.us-central1.sql.goog',
          connectionType: 'PRIVATE_SERVICE_CONNECT',
          dnsScope: 'INSTANCE',
        },
        {
          // Empty and root-only entries should be ignored
          name: '.',
          connectionType: 'PRIVATE_SERVICE_CONNECT',
          dnsScope: 'INSTANCE',
        },
      ],
      customSubjectAlternativeNames: [
        'db.example-customer.com.',
        'DB.EXAMPLE-CUSTOMER.COM',
        'alt.example-customer.com',
      ],
      serverCaMode: 'CUSTOMER_MANAGED_CAS_CA',
    });

    const fetcher = new SQLAdminFetcher();
    const instanceMetadata = await fetcher.getInstanceMetadata(
      instanceConnectionInfo
    );
    t.same(
      instanceMetadata.dnsNames,
      [
        'abcde.12345.us-central1.sql.goog',
        'write.12345.us-central1.sql-psc.goog',
        'legacy.us-central1.sql.goog',
        'db.example-customer.com',
        'alt.example-customer.com',
      ],
      'should collect deduplicated normalized authoritative DNS names'
    );
    t.equal(
      instanceMetadata.serverCaMode,
      'CUSTOMER_MANAGED_CAS_CA',
      'should return serverCaMode'
    );
  }
);

t.test(
  'getInstanceMetadata filters Google-managed Cloud SQL domains from customSubjectAlternativeNames',
  async t => {
    const instanceConnectionInfo: InstanceConnectionInfo = {
      projectId: 'my-project',
      regionId: 'us-east1',
      instanceId: 'my-instance',
    };
    mockSQLAdminGetInstanceMetadata(instanceConnectionInfo, {
      dnsName: 'legacy.us-central1.sql.goog.',
      dnsNames: [
        {
          name: 'abcde.12345.us-central1.sql.goog.',
          connectionType: 'PRIVATE_SERVICE_CONNECT',
          dnsScope: 'INSTANCE',
        },
      ],
      customSubjectAlternativeNames: [
        'db.example-customer.com',
        'write.cluster-a.global.sql-psc.goog',
        'instance-a.12345.us-central1.sql.goog.',
        'PRIMARY.123456789.CLUSTER.GLOBAL.SQL-PSA.GOOG',
        'instance-a.12345.us-central1.sql-psa-autopush.goog',
        'not-a-google-domain.sql.goog.example.com',
      ],
      serverCaMode: 'CUSTOMER_MANAGED_CAS_CA',
    });

    const fetcher = new SQLAdminFetcher();
    const instanceMetadata = await fetcher.getInstanceMetadata(
      instanceConnectionInfo
    );
    t.same(
      instanceMetadata.dnsNames,
      [
        'abcde.12345.us-central1.sql.goog',
        'legacy.us-central1.sql.goog',
        'db.example-customer.com',
        'not-a-google-domain.sql.goog.example.com',
      ],
      'should exclude Google-managed Cloud SQL domains from customSubjectAlternativeNames'
    );
  }
);

t.test(
  'getInstanceMetadata PSC auto DNS prioritization and dot trimming',
  async t => {
    const instanceConnectionInfo: InstanceConnectionInfo = {
      projectId: 'my-project',
      regionId: 'us-east1',
      instanceId: 'my-instance',
    };
    mockSQLAdminGetInstanceMetadata(instanceConnectionInfo, {
      dnsNames: [
        {
          name: 'abcde.12345.us-central1.sql.goog.',
          connectionType: 'PRIVATE_SERVICE_CONNECT',
          dnsScope: 'INSTANCE',
        },
        {
          name: 'abcde.12345.us-central1.sql-psc.goog.',
          connectionType: 'PRIVATE_SERVICE_CONNECT',
          dnsScope: 'INSTANCE',
        },
      ],
    });

    const fetcher = new SQLAdminFetcher();
    const instanceMetadata = await fetcher.getInstanceMetadata(
      instanceConnectionInfo
    );
    t.same(
      instanceMetadata.ipAddresses.psc,
      'abcde.12345.us-central1.sql-psc.goog',
      'should prioritize .sql-psc.goog and trim trailing dot'
    );
    t.same(
      instanceMetadata.dnsName,
      'abcde.12345.us-central1.sql-psc.goog',
      'should set dnsName to prioritized .sql-psc.goog'
    );
  }
);

t.test('getInstanceMetadata custom SQL Admin API endpoint', async t => {
  const sqlAdminAPIEndpoint = 'https://sqladmin.mydomain.com';
  new SQLAdminFetcher({sqlAdminAPIEndpoint});
  t.strictSame(
    sqlAdminOptions.rootUrl,
    sqlAdminAPIEndpoint,
    'should pass on the sql admin endpoint to the sqladmin lib'
  );
});

// dnsName without PSC enabled should result in no PSC ip type
t.test('getInstanceMetadata no ip', async t => {
  const instanceConnectionInfo: InstanceConnectionInfo = {
    projectId: 'no-ip-project',
    regionId: 'us-east1',
    instanceId: 'no-ip-instance',
  };
  mockSQLAdminGetInstanceMetadata(instanceConnectionInfo, {
    dnsName: 'abcde.12345.us-central1.sql.goog',
    dnsNames: null,
    ipAddresses: [],
    pscEnabled: false,
  });

  const fetcher = new SQLAdminFetcher();
  const res = await fetcher.getInstanceMetadata(instanceConnectionInfo);
  t.strictSame(res.ipAddresses, {}, 'should return empty ipAddresses');
});

t.test('getInstanceMetadata no valid cert', async t => {
  const instanceConnectionInfo: InstanceConnectionInfo = {
    projectId: 'no-cert-project',
    regionId: 'us-east1',
    instanceId: 'no-cert-instance',
  };
  mockSQLAdminGetInstanceMetadata(instanceConnectionInfo, {
    serverCaCert: {},
  });

  const fetcher = new SQLAdminFetcher();
  const res = await fetcher.getInstanceMetadata(instanceConnectionInfo);
  t.strictSame(
    res.serverCaCert,
    undefined,
    'should return undefined serverCaCert'
  );
});

t.test('getInstanceMetadata no response data', async t => {
  const instanceConnectionInfo: InstanceConnectionInfo = {
    projectId: 'no-response-data-project',
    regionId: 'us-east1',
    instanceId: 'no-response-data-instance',
  };
  mockEmptySQLAdminGetInstanceMetadata();

  const fetcher = new SQLAdminFetcher();
  t.rejects(
    fetcher.getInstanceMetadata(instanceConnectionInfo),
    {
      message:
        'Failed to find metadata on project id: no-response-data-project and instance id: no-response-data-instance. Ensure network connectivity and validate the provided `instanceConnectionName` config value',
      code: 'ENOSQLADMIN',
    },
    'should throw no response data error'
  );
});

t.test('getInstanceMetadata no valid region', async t => {
  const instanceConnectionInfo: InstanceConnectionInfo = {
    projectId: 'no-region-project',
    regionId: 'us-east1',
    instanceId: 'no-region-instance',
  };
  mockSQLAdminGetInstanceMetadata(instanceConnectionInfo, {
    region: undefined,
  });

  const fetcher = new SQLAdminFetcher();
  t.rejects(
    fetcher.getInstanceMetadata(instanceConnectionInfo),
    {
      code: 'ENOSQLADMINREGION',
    },
    'should throw no region found error'
  );
});

t.test('getInstanceMetadata invalid region', async t => {
  const instanceConnectionInfo: InstanceConnectionInfo = {
    projectId: 'invalid-region-project',
    regionId: 'us-east1',
    instanceId: 'invalid-region-instance',
  };
  mockSQLAdminGetInstanceMetadata(instanceConnectionInfo, {
    region: 'something-else',
  });

  const fetcher = new SQLAdminFetcher();
  t.rejects(
    fetcher.getInstanceMetadata(instanceConnectionInfo),
    {
      message:
        'Provided region was mismatched. Got something-else, want us-east1',
      code: 'EBADSQLADMINREGION',
    },
    'should throw invalid region error'
  );
});

t.test('getEphemeralCertificate', async t => {
  const instanceConnectionInfo: InstanceConnectionInfo = {
    projectId: 'my-project',
    regionId: 'us-east1',
    instanceId: 'my-instance',
  };
  mockSQLAdminGenerateEphemeralCert(instanceConnectionInfo);

  const fetcher = new SQLAdminFetcher();
  const ephemeralCert = await fetcher.getEphemeralCertificate(
    instanceConnectionInfo,
    'key',
    AuthTypes.PASSWORD
  );
  t.same(
    ephemeralCert,
    {
      cert: CLIENT_CERT,
      expirationTime: '3022-07-22T17:53:09.000Z',
    },
    'should return expected ssl cert'
  );
});

t.test('getEphemeralCertificate no resulting certificate', async t => {
  const instanceConnectionInfo: InstanceConnectionInfo = {
    projectId: 'no-cert-project',
    regionId: 'us-east1',
    instanceId: 'no-cert-instance',
  };
  mockSQLAdminGenerateEphemeralCert(instanceConnectionInfo, {
    ephemeralCert: undefined,
  });

  const fetcher = new SQLAdminFetcher();
  t.rejects(
    fetcher.getEphemeralCertificate(
      instanceConnectionInfo,
      'key',
      AuthTypes.PASSWORD
    ),
    {
      code: 'ENOSQLADMINEPH',
    },
    'should throw no response data error on no ephemeral cert response data'
  );
});

t.test('getEphemeralCertificate no response data', async t => {
  const instanceConnectionInfo: InstanceConnectionInfo = {
    projectId: 'no-response-data-project',
    regionId: 'us-east1',
    instanceId: 'no-response-data-instance',
  };
  mockEmptySQLAdminGenerateEphemeralCert();

  const fetcher = new SQLAdminFetcher();
  t.rejects(
    fetcher.getEphemeralCertificate(
      instanceConnectionInfo,
      'key',
      AuthTypes.PASSWORD
    ),
    {
      message:
        'Failed to find metadata on project id: no-response-data-project and instance id: no-response-data-instance. Ensure network connectivity and validate the provided `instanceConnectionName` config value',
      code: 'ENOSQLADMIN',
    },
    'should throw no response data error on no ephemeral cert response data'
  );
});

t.test('getEphemeralCertificate no access token', async t => {
  const instanceConnectionInfo: InstanceConnectionInfo = {
    projectId: 'my-project',
    regionId: 'us-east1',
    instanceId: 'my-instance',
  };
  const {SQLAdminFetcher} = t.mockRequire('../src/sqladmin-fetcher', {
    'google-auth-library': {
      GoogleAuth: class {
        async getAccessToken() {
          return '';
        }
        async getClient() {
          return {};
        }
      },
    },
    '@googleapis/sqladmin': {
      sqladmin_v1beta4: {Sqladmin},
    },
  });
  mockSQLAdminGenerateEphemeralCert(instanceConnectionInfo);

  const loginAuth = {};
  const fetcher = new SQLAdminFetcher({loginAuth});

  t.rejects(
    fetcher.getEphemeralCertificate(
      instanceConnectionInfo,
      'key',
      AuthTypes.IAM
    ),
    {
      message: 'Failed to get access token for automatic IAM authentication.',
      code: 'ENOACCESSTOKEN',
    },
    'should throw no access token error'
  );
});

t.test('getEphemeralCertificate sets access token on IAM', async t => {
  const instanceConnectionInfo: InstanceConnectionInfo = {
    projectId: 'my-project',
    regionId: 'us-east1',
    instanceId: 'my-instance',
  };
  const {SQLAdminFetcher} = t.mockRequire('../src/sqladmin-fetcher', {
    'google-auth-library': {
      GoogleAuth: class {
        async getAccessToken() {
          return 'token';
        }
        async getClient() {
          return {
            credentials: {
              expire_date: '2033-01-06T10:00:00.232Z',
            },
          };
        }
      },
    },
    '@googleapis/sqladmin': {
      sqladmin_v1beta4: {Sqladmin},
    },
  });
  const loginAuth = {};

  sqlAdminClient.generateEphemeralCert = ({requestBody}) => {
    t.hasProp(
      requestBody,
      'access_token',
      'should have access_token in request body'
    );
    return {
      data: {
        ephemeralCert: ephCertResponse,
      },
    };
  };

  const fetcher = new SQLAdminFetcher({loginAuth});
  const ephemeralCert = await fetcher.getEphemeralCertificate(
    instanceConnectionInfo,
    'key',
    AuthTypes.IAM
  );

  t.same(ephemeralCert.cert, CLIENT_CERT, 'should return expected ssl cert');
});

t.test('resolveConnectSettings', async t => {
  sqlAdminClient.resolve = async ({location, dnsName}) => {
    t.equal(location, 'us-central1');
    t.equal(dnsName, 'my-dns.example.com.');
    return {
      data: {
        connectionName: 'my-project:us-central1:my-instance',
      },
    };
  };

  const fetcher = new SQLAdminFetcher();
  const connectionName = await fetcher.resolveConnectSettings(
    'us-central1',
    'my-dns.example.com'
  );
  t.equal(connectionName, 'my-project:us-central1:my-instance');
});

t.test('resolveConnectSettings error', async t => {
  sqlAdminClient.resolve = async () => {
    throw new Error('API error');
  };

  const fetcher = new SQLAdminFetcher();
  await t.rejects(
    fetcher.resolveConnectSettings('us-central1', 'my-dns.example.com'),
    {
      code: 'ENOSQLADMINRESOLVE',
      message: /Failed to resolve connect settings for DNS name/,
    }
  );
});

t.test('resolveConnectSettings universe domain', async t => {
  // Use the real @googleapis/sqladmin client, so the request goes through
  // the universe domain handling of googleapis-common. The auth client
  // records the URL of each request it is asked to send.
  const {SQLAdminFetcher} = t.mockRequire('../src/sqladmin-fetcher', {});
  class RecordingAuthClient {
    readonly universeDomain: string;
    readonly requests: string[] = [];
    constructor(universeDomain: string) {
      this.universeDomain = universeDomain;
    }
    async request(opts: {url: string}) {
      this.requests.push(String(opts.url));
      return {data: {connectionName: 'my-project:us-central1:my-instance'}};
    }
  }
  const resolveUrl = (host: string) =>
    `https://${host}/sql/v1beta4/locations/us-central1/dns/my-dns.example.com.:resolveConnectSettings`;

  t.test('defaults to googleapis.com', async t => {
    setUniverseDomainEnv(t, undefined);
    const authClient = new RecordingAuthClient('googleapis.com');
    const fetcher = new SQLAdminFetcher({loginAuth: authClient});
    t.equal(
      await fetcher.resolveConnectSettings('us-central1', 'my-dns.example.com'),
      'my-project:us-central1:my-instance'
    );
    t.strictSame(authClient.requests, [resolveUrl('sqladmin.googleapis.com')]);
  });

  t.test('rejects credentials from another universe (default)', async t => {
    setUniverseDomainEnv(t, undefined);
    const authClient = new RecordingAuthClient('my-universe.example');
    const fetcher = new SQLAdminFetcher({loginAuth: authClient});
    const err = await fetcher
      .resolveConnectSettings('us-central1', 'my-dns.example.com')
      .then(
        () => undefined,
        (e: {code: string; errors: Error[]}) => e
      );
    t.equal(err?.code, 'ENOSQLADMINRESOLVE');
    t.match(
      err?.errors[0]?.message,
      /does not match the universe domain found in the credentials/
    );
    t.strictSame(authClient.requests, [], 'should not send any request');
  });

  t.test('explicit sqlAdminAPIEndpoint still wins', async t => {
    setUniverseDomainEnv(t, undefined);
    const authClient = new RecordingAuthClient('my-universe.example');
    const fetcher = new SQLAdminFetcher({
      loginAuth: authClient,
      universeDomain: 'my-universe.example',
      sqlAdminAPIEndpoint: 'https://custom-admin.example.com',
    });
    t.equal(
      await fetcher.resolveConnectSettings('us-central1', 'my-dns.example.com'),
      'my-project:us-central1:my-instance'
    );
    t.strictSame(authClient.requests, [resolveUrl('custom-admin.example.com')]);
  });

  const configs = [
    {name: 'universeDomain option', universeDomain: 'my-universe.example'},
    {name: 'GOOGLE_CLOUD_UNIVERSE_DOMAIN', env: 'my-universe.example'},
  ];
  for (const config of configs) {
    t.test(`uses the configured universe (${config.name})`, async t => {
      setUniverseDomainEnv(t, config.env);
      const authClient = new RecordingAuthClient('my-universe.example');
      const fetcher = new SQLAdminFetcher({
        loginAuth: authClient,
        universeDomain: config.universeDomain,
      });
      t.equal(
        await fetcher.resolveConnectSettings(
          'us-central1',
          'my-dns.example.com'
        ),
        'my-project:us-central1:my-instance'
      );
      t.strictSame(authClient.requests, [
        resolveUrl('sqladmin.my-universe.example'),
      ]);
    });

    t.test(
      `rejects credentials from another universe (${config.name})`,
      async t => {
        setUniverseDomainEnv(t, config.env);
        const authClient = new RecordingAuthClient('googleapis.com');
        const fetcher = new SQLAdminFetcher({
          loginAuth: authClient,
          universeDomain: config.universeDomain,
        });
        const err = await fetcher
          .resolveConnectSettings('us-central1', 'my-dns.example.com')
          .then(
            () => undefined,
            (e: {code: string; errors: Error[]}) => e
          );
        t.equal(err?.code, 'ENOSQLADMINRESOLVE');
        t.match(
          err?.errors[0]?.message,
          /does not match the universe domain found in the credentials/
        );
        t.strictSame(authClient.requests, [], 'should not send any request');
      }
    );
  }
});
