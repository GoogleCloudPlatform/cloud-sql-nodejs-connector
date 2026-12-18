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

import * as http from 'node:http';
import {AddressInfo} from 'node:net';
import * as grpc from '@grpc/grpc-js';
import {protos} from '@google-cloud/monitoring';
import {ValueType} from '@opentelemetry/api';
import {resourceFromAttributes} from '@opentelemetry/resources';
import {
  AggregationTemporality,
  DataPointType,
  InstrumentType,
  ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import {AuthClient, Compute, GoogleAuth, JWT} from 'google-auth-library';
import t from 'tap';
import {AuthTypes} from '../src/auth-types';
import {CloudSQLConnectorError} from '../src/errors';
import {IpAddressTypes} from '../src/ip-addresses';
import {CONNECTOR_VERSION, SQLAdminFetcher} from '../src/sqladmin-fetcher';
import {
  authTypeValue,
  classifyDialError,
  ComputePlatform,
  CONNECT_LATENCY_BUCKETS_MS,
  CONNECT_SUCCESS,
  CONNECTION_DURATION_BUCKETS_S,
  createIsolatedMetricsAuth,
  cumulativeInterval,
  DEFAULT_PERMANENT_INITIAL_BACKOFF_MS,
  detectComputePlatformFromEnv,
  detectDatabaseEngineType,
  formatRemediationHint,
  getGceMetadataForTests,
  ipTypeValue,
  isDefaultUniverseEndpoint,
  MAX_PROJECT_PROVIDERS,
  METADATA_UNIVERSE_PATH,
  METADATA_ZONE_PATH,
  MONITORED_RESOURCE,
  MONITORING_WRITE_SCOPE,
  MonitoringClientLike,
  NullMetricRecorder,
  parseClientRegionFromZone,
  parseComputePlatform,
  PART_CLIENT_TO_PROXY,
  queryMetadataHttp,
  resetMetadataCacheForTests,
  resetPermanentErrorWarningForTests,
  sanitizeLogValue,
  ServiceTimeSeriesExporter,
  STATUS_API_CALL_FAILED,
  STATUS_AUTH_ERROR,
  STATUS_DNS_LOOKUP_ERROR,
  STATUS_REFRESH_FAILED_ERROR,
  STATUS_RESOURCE_EXHAUSTED,
  STATUS_UNKNOWN_ERROR,
  STATUS_USER_ERROR,
  TelemetryManager,
  TelemetryProvider,
  UNKNOWN_VALUE,
} from '../src/telemetry';

class StubAuthClient extends AuthClient {
  readonly universeDomain: string;
  constructor(universeDomain = 'googleapis.com') {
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

function makeTestAuth(
  universeDomain = 'googleapis.com'
): GoogleAuth<AuthClient> {
  return new GoogleAuth({authClient: new StubAuthClient(universeDomain)});
}

class FakeMonitoringClient implements MonitoringClientLike {
  requests: protos.google.monitoring.v3.ICreateTimeSeriesRequest[] = [];
  closed = false;
  error?: Error;

  async createServiceTimeSeries(
    request: protos.google.monitoring.v3.ICreateTimeSeriesRequest
  ): Promise<void> {
    this.requests.push(request);
    if (this.error) {
      throw this.error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

t.test('exponential histogram bucket boundaries match Go spec', async t => {
  t.equal(CONNECT_LATENCY_BUCKETS_MS.length, 20);
  t.equal(CONNECT_LATENCY_BUCKETS_MS[0], 1);
  t.equal(CONNECT_LATENCY_BUCKETS_MS[19], 300_000);
  const latRatio =
    CONNECT_LATENCY_BUCKETS_MS[1] / CONNECT_LATENCY_BUCKETS_MS[0];
  for (let i = 1; i < CONNECT_LATENCY_BUCKETS_MS.length; i++) {
    const ratio =
      CONNECT_LATENCY_BUCKETS_MS[i] / CONNECT_LATENCY_BUCKETS_MS[i - 1];
    t.ok(Math.abs(ratio - latRatio) < 1e-6, `latency ratio ${i}`);
  }

  t.equal(CONNECTION_DURATION_BUCKETS_S.length, 50);
  t.equal(CONNECTION_DURATION_BUCKETS_S[0], 0.1);
  t.equal(CONNECTION_DURATION_BUCKETS_S[49], 86_400);
  const durRatio =
    CONNECTION_DURATION_BUCKETS_S[1] / CONNECTION_DURATION_BUCKETS_S[0];
  for (let i = 1; i < CONNECTION_DURATION_BUCKETS_S.length; i++) {
    const ratio =
      CONNECTION_DURATION_BUCKETS_S[i] / CONNECTION_DURATION_BUCKETS_S[i - 1];
    t.ok(Math.abs(ratio - durRatio) < 1e-6, `duration ratio ${i}`);
  }
});

t.test('parseComputePlatform and label helpers', async t => {
  t.equal(parseComputePlatform(' GKE '), ComputePlatform.GKE);
  t.equal(parseComputePlatform('AI_STUDIO'), ComputePlatform.AI_STUDIO);
  t.throws(
    () => parseComputePlatform('unknown_cloud'),
    {code: 'EINVALIDOPTION'},
    'rejects unknown platform'
  );

  t.equal(isDefaultUniverseEndpoint(undefined), true);
  t.equal(isDefaultUniverseEndpoint('https://sqladmin.googleapis.com'), true);
  t.equal(isDefaultUniverseEndpoint('https://googleapis.com'), true);
  t.equal(isDefaultUniverseEndpoint('https://custom.example.com'), false);
  t.equal(isDefaultUniverseEndpoint('https://notgoogleapis.com'), false);

  t.equal(authTypeValue(AuthTypes.IAM), 'iam');
  t.equal(authTypeValue(AuthTypes.PASSWORD), 'built_in');
  t.equal(ipTypeValue(IpAddressTypes.PUBLIC), 'public');
  t.equal(ipTypeValue(IpAddressTypes.PRIVATE), 'private');
  t.equal(ipTypeValue(IpAddressTypes.PSC), 'psc');
  t.equal(ipTypeValue(IpAddressTypes.SQL_DATA), 'sql_data');
  t.equal(ipTypeValue(undefined), UNKNOWN_VALUE);

  t.equal(detectDatabaseEngineType('MYSQL_8_0'), 'mysql');
  t.equal(detectDatabaseEngineType('POSTGRES_16'), 'postgresql');
  t.equal(detectDatabaseEngineType('SQLSERVER_2022'), 'sqlserver');
  t.equal(detectDatabaseEngineType(undefined), UNKNOWN_VALUE);

  t.equal(
    parseClientRegionFromZone('projects/123/zones/us-central1-a'),
    'us-central1'
  );
  t.equal(parseClientRegionFromZone(undefined), UNKNOWN_VALUE);
});

t.test('detectComputePlatformFromEnv priority order', async t => {
  const keys = [
    'KUBERNETES_SERVICE_HOST',
    'K_SERVICE',
    'GAE_SERVICE',
    'FUNCTION_NAME',
  ];
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  t.teardown(() => {
    for (const k of keys) {
      if (saved[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = saved[k];
      }
    }
  });

  t.equal(detectComputePlatformFromEnv(false), UNKNOWN_VALUE);
  t.equal(detectComputePlatformFromEnv(true), ComputePlatform.GCE);
  process.env.FUNCTION_NAME = 'fn';
  t.equal(detectComputePlatformFromEnv(true), ComputePlatform.CLOUD_FUNCTIONS);
  process.env.GAE_SERVICE = 'svc';
  t.equal(detectComputePlatformFromEnv(true), ComputePlatform.APP_ENGINE);
  process.env.K_SERVICE = 'run';
  t.equal(detectComputePlatformFromEnv(true), ComputePlatform.CLOUD_RUN);
  process.env.KUBERNETES_SERVICE_HOST = '10.0.0.1';
  t.equal(detectComputePlatformFromEnv(true), ComputePlatform.GKE);
});

t.test('classifyDialError precedence', async t => {
  t.same(classifyDialError(undefined), ['', CONNECT_SUCCESS]);
  t.same(
    classifyDialError(
      new CloudSQLConnectorError({
        message: 'cooldown',
        code: 'ERESOURCEEXHAUSTED',
      })
    ),
    [PART_CLIENT_TO_PROXY, STATUS_RESOURCE_EXHAUSTED]
  );
  t.same(classifyDialError({code: grpc.status.RESOURCE_EXHAUSTED}), [
    PART_CLIENT_TO_PROXY,
    STATUS_RESOURCE_EXHAUSTED,
  ]);
  t.same(classifyDialError({code: grpc.status.PERMISSION_DENIED}), [
    PART_CLIENT_TO_PROXY,
    STATUS_AUTH_ERROR,
  ]);
  t.same(classifyDialError({code: grpc.status.INVALID_ARGUMENT}), [
    PART_CLIENT_TO_PROXY,
    STATUS_API_CALL_FAILED,
  ]);
  t.same(classifyDialError({response: {status: 429}}), [
    PART_CLIENT_TO_PROXY,
    STATUS_RESOURCE_EXHAUSTED,
  ]);
  t.same(classifyDialError({response: {status: 403}}), [
    PART_CLIENT_TO_PROXY,
    STATUS_AUTH_ERROR,
  ]);
  t.same(
    classifyDialError({
      response: {status: 403},
      errors: [{reason: 'rateLimitExceeded'}],
    }),
    [PART_CLIENT_TO_PROXY, STATUS_RESOURCE_EXHAUSTED]
  );
  t.same(
    classifyDialError({
      response: {
        status: 403,
        data: {error: {errors: [{reason: 'quotaExceeded'}]}},
      },
    }),
    [PART_CLIENT_TO_PROXY, STATUS_RESOURCE_EXHAUSTED]
  );
  t.same(
    classifyDialError(
      new CloudSQLConnectorError({message: 'bad', code: 'EINVALIDOPTION'})
    ),
    [PART_CLIENT_TO_PROXY, STATUS_USER_ERROR]
  );
  t.same(
    classifyDialError(
      new CloudSQLConnectorError({
        message: 'bad icn',
        code: 'EBADCONNECTIONNAME',
      })
    ),
    [PART_CLIENT_TO_PROXY, STATUS_USER_ERROR]
  );
  t.same(classifyDialError({code: 'ENOTFOUND'}), [
    PART_CLIENT_TO_PROXY,
    STATUS_DNS_LOOKUP_ERROR,
  ]);
  t.same(classifyDialError(new Error('refresh boom'), true), [
    PART_CLIENT_TO_PROXY,
    STATUS_REFRESH_FAILED_ERROR,
  ]);
  for (const code of [
    'ENOSQLADMIN',
    'ENOSQLADMINREGION',
    'EBADSQLADMINREGION',
    'ENOSQLADMINEPH',
    'ENOACCESSTOKEN',
    'ENOSQLADMINRESOLVE',
    'EPARSESQLADMINEPH',
    'ENOINSTANCEINFO',
  ]) {
    t.same(
      classifyDialError(new CloudSQLConnectorError({message: code, code})),
      [PART_CLIENT_TO_PROXY, STATUS_REFRESH_FAILED_ERROR],
      `classifies ${code} as refresh_failed_error`
    );
  }
  t.same(classifyDialError(new Error('unexpected')), [
    UNKNOWN_VALUE,
    STATUS_UNKNOWN_ERROR,
  ]);
});

t.test(
  'TelemetryProvider exports all 5 metrics with InstanceClient',
  async t => {
    const prevServiceName = process.env.OTEL_SERVICE_NAME;
    const prevResAttrs = process.env.OTEL_RESOURCE_ATTRIBUTES;
    process.env.OTEL_SERVICE_NAME = 'leaked-svc';
    process.env.OTEL_RESOURCE_ATTRIBUTES = 'custom_key=leaked';
    t.teardown(() => {
      if (prevServiceName === undefined) {
        delete process.env.OTEL_SERVICE_NAME;
      } else {
        process.env.OTEL_SERVICE_NAME = prevServiceName;
      }
      if (prevResAttrs === undefined) {
        delete process.env.OTEL_RESOURCE_ATTRIBUTES;
      } else {
        process.env.OTEL_RESOURCE_ATTRIBUTES = prevResAttrs;
      }
    });

    const client = new FakeMonitoringClient();
    const provider = new TelemetryProvider({
      projectId: 'my-project',
      clientUid: 'uid-node-1',
      applicationName: 'checkout-api',
      clientRegion: 'us-central1',
      computePlatform: ComputePlatform.CLOUD_RUN,
      connectorVersion: '1.13.2',
      monitoringClient: client,
      exportIntervalMs: 60_000,
    });

    const rec = provider.createRecorder(
      'my-project',
      'us-east1',
      'my-instance',
      'postgresql'
    );
    const attrs = {
      authType: AuthTypes.IAM,
      ipType: IpAddressTypes.PRIVATE,
      dialStatus: CONNECT_SUCCESS,
      connectionPart: '',
      attemptStatus: CONNECT_SUCCESS,
    };
    rec.recordOpenConnection(attrs);
    rec.recordConnectLatencies(attrs, 35);
    rec.recordOpenConnectionCount(attrs);
    rec.recordClosedConnection(attrs);
    rec.recordClosedConnectionCount(attrs);
    rec.recordConnectionDuration(attrs, 8.2);

    await provider.shutdown();
    t.equal(
      client.closed,
      false,
      'provider shutdown does not close shared client'
    );

    const byType = new Map<string, protos.google.monitoring.v3.ITimeSeries>();
    for (const req of client.requests) {
      t.equal(req.name, 'projects/my-project');
      for (const ts of req.timeSeries || []) {
        if (ts.metric?.type) {
          byType.set(ts.metric.type, ts);
        }
      }
    }

    t.equal(byType.size, 5, 'all 5 metrics exported');
    for (const ts of byType.values()) {
      t.equal(ts.resource?.type, MONITORED_RESOURCE);
      t.same(ts.resource?.labels, {
        resource_container: 'my-project',
        resource_id: 'my-project:my-instance',
        client_uid: 'uid-node-1',
        application_name: 'checkout-api',
        region: 'us-east1',
        client_region: 'us-central1',
        compute_platform: 'cloud_run',
        connector_type: 'nodejs',
        connector_version: '1.13.2',
        database_engine_type: 'postgresql',
      });
      t.notOk(ts.metric?.labels?.['service.name']);
      t.notOk(ts.metric?.labels?.['custom_key']);
    }

    const openCount = byType.get(
      'cloudsql.googleapis.com/client/connector/open_connection_count'
    );
    t.same(openCount?.metric?.labels, {
      instance_auth_type: 'iam',
      instance_ip_type: 'private',
      connection_part: '',
      status: 'success',
    });
    t.equal(openCount?.points?.[0].value?.int64Value, 1);

    const openGauge = byType.get(
      'cloudsql.googleapis.com/client/connector/open_connections'
    );
    t.equal(
      openGauge?.metricKind,
      protos.google.api.MetricDescriptor.MetricKind.GAUGE
    );
    t.equal(openGauge?.points?.[0].value?.int64Value, 0);

    const lat = byType.get(
      'cloudsql.googleapis.com/client/connector/connect_latencies'
    );
    t.same(
      lat?.points?.[0].value?.distributionValue?.bucketOptions?.explicitBuckets
        ?.bounds,
      CONNECT_LATENCY_BUCKETS_MS
    );

    const dur = byType.get(
      'cloudsql.googleapis.com/client/connector/connection_durations'
    );
    t.same(
      dur?.points?.[0].value?.distributionValue?.bucketOptions?.explicitBuckets
        ?.bounds,
      CONNECTION_DURATION_BUCKETS_S
    );
  }
);

t.test(
  'permanent export error warns once and backs off, benign errors do not',
  async t => {
    resetPermanentErrorWarningForTests();
    const warnings: string[] = [];
    t.teardown(() => {
      resetPermanentErrorWarningForTests();
    });

    const client = new FakeMonitoringClient();
    const exporter = new ServiceTimeSeriesExporter(
      'my-project',
      client,
      'sa@my-project.iam.gserviceaccount.com',
      {warnFn: (msg: string) => warnings.push(msg)}
    );

    const permErr = Object.assign(new Error('Permission denied\ndetails'), {
      code: grpc.status.PERMISSION_DENIED,
    });
    exporter.handleError(permErr, Date.now() + 10_000);
    exporter.handleError(permErr, Date.now() + 10_000);

    t.equal(warnings.length, 1, 'warns at most once per process');
    t.ok(warnings[0].includes('roles/monitoring.metricWriter'));
    t.ok(warnings[0].includes('sa@my-project.iam.gserviceaccount.com'));
    t.ok(warnings[0].includes('enableBuiltInMetrics: false'));
    t.notOk(warnings[0].includes('\n'), 'single-line warning');
    t.ok(
      exporter.getBackoffMsForTests() >= DEFAULT_PERMANENT_INITIAL_BACKOFF_MS
    );

    // Remediation variants.
    t.ok(
      formatRemediationHint(
        Object.assign(new Error('insufficient authentication scopes'), {
          code: grpc.status.PERMISSION_DENIED,
        }),
        'p1',
        ''
      ).includes(MONITORING_WRITE_SCOPE)
    );
    t.equal(
      formatRemediationHint(
        Object.assign(new Error('SERVICE_DISABLED'), {
          code: grpc.status.PERMISSION_DENIED,
        }),
        'p1',
        ''
      ),
      'To fix, enable the Cloud Monitoring API (monitoring.googleapis.com) on project p1. To turn built-in metrics off, pass enableBuiltInMetrics: false to new Connector().'
    );
    t.equal(
      formatRemediationHint(
        Object.assign(new Error('API disabled'), {
          code: grpc.status.PERMISSION_DENIED,
          statusDetails: [
            {
              reason: 'SERVICE_DISABLED',
              metadata: {consumer: 'projects/billed-proj'},
            },
          ],
        }),
        'p1',
        ''
      ),
      'To fix, enable the Cloud Monitoring API (monitoring.googleapis.com) on project billed-proj. To turn built-in metrics off, pass enableBuiltInMetrics: false to new Connector().'
    );
    t.equal(
      formatRemediationHint(
        Object.assign(new Error('API disabled'), {
          code: grpc.status.PERMISSION_DENIED,
          statusDetails: [
            {
              reason: 'SERVICE_DISABLED',
              metadata: {
                containerInfo: 'human-readable-proj',
                consumer: 'projects/123456789',
              },
            },
          ],
        }),
        'p1',
        ''
      ),
      'To fix, enable the Cloud Monitoring API (monitoring.googleapis.com) on project human-readable-proj. To turn built-in metrics off, pass enableBuiltInMetrics: false to new Connector().',
      'containerInfo takes precedence over consumer'
    );
    t.ok(
      formatRemediationHint(
        Object.assign(new Error('universe domain mismatch'), {
          code: grpc.status.UNAUTHENTICATED,
        }),
        'p1',
        ''
      ).includes('universeDomain')
    );

    // Benign write-too-frequent and cancel errors do not back off.
    const exporter2 = new ServiceTimeSeriesExporter('my-project', client);
    exporter2.handleError(
      Object.assign(
        new Error(
          'One or more points were written more frequently than the maximum sampling period'
        ),
        {code: grpc.status.FAILED_PRECONDITION}
      ),
      Date.now() + 10_000
    );
    exporter2.handleError(
      Object.assign(new Error('cancelled'), {code: grpc.status.CANCELLED}),
      Date.now() + 10_000
    );
    t.equal(exporter2.getBackoffMsForTests(), 0);
  }
);

t.test(
  'TelemetryManager isolates caller GoogleAuth and JWT AuthClient from MetricServiceClient mutation',
  async t => {
    const callerJwt = new JWT({
      email: 'test@example.iam.gserviceaccount.com',
      key: 'not-used-in-init',
    });
    const callerAuth = new GoogleAuth({authClient: callerJwt});

    const mgr1 = new TelemetryManager({
      metricsAuth: callerAuth,
      usedDefaultCredentials: false,
      metadataFetcher: async () => undefined,
    });
    await mgr1.ensureInitialized();
    await mgr1.shutdown();

    t.equal(
      callerAuth.defaultServicePath,
      undefined,
      'GoogleAuth defaultServicePath untouched'
    );
    t.equal(
      callerAuth.useJWTAccessWithScope,
      undefined,
      'GoogleAuth useJWTAccessWithScope untouched'
    );
    t.equal(
      callerAuth.defaultScopes,
      undefined,
      'GoogleAuth defaultScopes untouched'
    );
    t.equal(
      callerJwt.defaultServicePath,
      undefined,
      'JWT defaultServicePath untouched'
    );
    t.equal(
      callerJwt.useJWTAccessWithScope,
      undefined,
      'JWT useJWTAccessWithScope untouched'
    );
    t.equal(callerJwt.defaultScopes, undefined, 'JWT defaultScopes untouched');

    const directJwt = new JWT({
      email: 'direct@example.iam.gserviceaccount.com',
      key: 'not-used-in-init',
    });
    const fetcher = new SQLAdminFetcher({loginAuth: directJwt});
    const mgr2 = new TelemetryManager({
      metricsAuth: fetcher.metricsAuth,
      usedDefaultCredentials: fetcher.usedDefaultCredentials,
      metadataFetcher: async () => undefined,
    });
    await mgr2.ensureInitialized();
    await mgr2.shutdown();

    t.equal(
      directJwt.defaultServicePath,
      undefined,
      'direct JWT AuthClient defaultServicePath untouched'
    );
    t.equal(
      directJwt.useJWTAccessWithScope,
      undefined,
      'direct JWT AuthClient useJWTAccessWithScope untouched'
    );
    t.equal(
      directJwt.defaultScopes,
      undefined,
      'direct JWT AuthClient defaultScopes untouched'
    );
  }
);

t.test(
  'TelemetryManager sets libName, libVersion, userAgent and skips email metadata off-GCP',
  async t => {
    const prevCreds = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    t.teardown(() => {
      if (prevCreds === undefined) {
        delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      } else {
        process.env.GOOGLE_APPLICATION_CREDENTIALS = prevCreds;
      }
    });

    let capturedOpts: Record<string, unknown> | undefined;
    const fetchedPaths: string[] = [];
    const client = new FakeMonitoringClient();

    const mgr = new TelemetryManager({
      metricsAuth: makeTestAuth(),
      usedDefaultCredentials: true,
      userAgent: 'custom-app/1.0',
      monitoringClientFactory: opts => {
        capturedOpts = opts;
        return client;
      },
      metadataFetcher: async path => {
        fetchedPaths.push(path);
        return undefined;
      },
    });
    await mgr.ensureInitialized();
    await mgr.shutdown();

    t.equal(capturedOpts?.libName, 'cloud-sql-nodejs-connector');
    t.equal(capturedOpts?.libVersion, CONNECTOR_VERSION);
    t.equal(capturedOpts?.['grpc.primary_user_agent'], 'custom-app/1.0');
    t.equal(
      fetchedPaths.length,
      1,
      'only zone metadata queried when off-GCP (email metadata skipped)'
    );
    t.equal(fetchedPaths[0], METADATA_ZONE_PATH);
  }
);

t.test(
  'immutable recorder on database_engine_type upgrade keeps open_connections balanced',
  async t => {
    const client = new FakeMonitoringClient();
    const mgr = new TelemetryManager({
      metricsAuth: makeTestAuth(),
      usedDefaultCredentials: false,
      monitoringClientFactory: () => client,
      metadataFetcher: async () => undefined,
    });
    await mgr.ensureInitialized();

    const attrs = {
      authType: AuthTypes.PASSWORD,
      ipType: IpAddressTypes.SQL_DATA,
      dialStatus: CONNECT_SUCCESS,
      connectionPart: '',
      attemptStatus: CONNECT_SUCCESS,
    };

    // Connection 1 opens while engine is still unknown.
    const recUnknown = mgr.getRecorder('proj', 'us-central1', 'inst');
    recUnknown.recordOpenConnection(attrs);

    // Engine is discovered as postgresql; cached recorder is replaced.
    const recPg = mgr.getRecorder('proj', 'us-central1', 'inst', 'postgresql');
    t.not(recPg, recUnknown, 'engine upgrade creates a new immutable recorder');
    recPg.recordOpenConnection(attrs);
    recPg.recordClosedConnection(attrs);

    // Connection 1 closes on its original recorder reference.
    recUnknown.recordClosedConnection(attrs);

    await mgr.shutdown();

    const openGaugeByEngine = new Map<string, number>();
    for (const req of client.requests) {
      for (const ts of req.timeSeries || []) {
        if (
          ts.metric?.type ===
          'cloudsql.googleapis.com/client/connector/open_connections'
        ) {
          const engine = ts.resource?.labels?.database_engine_type ?? '';
          openGaugeByEngine.set(
            engine,
            Number(ts.points?.[0].value?.int64Value ?? -999)
          );
        }
      }
    }

    t.equal(openGaugeByEngine.get('unknown'), 0, 'unknown engine gauge is 0');
    t.equal(
      openGaugeByEngine.get('postgresql'),
      0,
      'postgresql engine gauge is 0'
    );
  }
);

t.test(
  'onShutdown waits for in-flight periodic export then flushes final metrics',
  async t => {
    let releaseFirstExport!: () => void;
    let firstExportStarted!: () => void;
    const firstStartedPromise = new Promise<void>(resolve => {
      firstExportStarted = resolve;
    });
    const firstReleasePromise = new Promise<void>(resolve => {
      releaseFirstExport = resolve;
    });

    let callCount = 0;
    const requests: protos.google.monitoring.v3.ICreateTimeSeriesRequest[] = [];
    const client: MonitoringClientLike = {
      async createServiceTimeSeries(req) {
        callCount += 1;
        requests.push(req);
        if (callCount === 1) {
          firstExportStarted();
          await firstReleasePromise;
        }
      },
      async close() {},
    };

    const provider = new TelemetryProvider({
      projectId: 'my-project',
      clientUid: 'uid-shutdown',
      applicationName: 'app',
      clientRegion: 'us-central1',
      computePlatform: ComputePlatform.GCE,
      connectorVersion: '1.13.2',
      monitoringClient: client,
      exportIntervalMs: 25,
    });

    const rec = provider.createRecorder(
      'my-project',
      'us-east1',
      'inst',
      'postgresql'
    );
    const attrs = {
      authType: AuthTypes.PASSWORD,
      ipType: IpAddressTypes.PUBLIC,
      dialStatus: CONNECT_SUCCESS,
      connectionPart: '',
      attemptStatus: CONNECT_SUCCESS,
    };
    rec.recordOpenConnection(attrs);

    // Wait for the unref'd periodic export timer to fire and block in-flight.
    const keepAlive = setTimeout(() => {}, 5_000);
    try {
      await firstStartedPromise;
    } finally {
      clearTimeout(keepAlive);
    }

    // Record close while periodic export is in flight, then initiate shutdown.
    rec.recordClosedConnection(attrs);
    rec.recordClosedConnectionCount(attrs);
    const shutdownPromise = provider.shutdown();
    releaseFirstExport();
    await shutdownPromise;

    t.ok(
      callCount >= 2,
      'runs a final export after awaiting the in-flight periodic export'
    );
    const lastReq = requests[requests.length - 1];
    const openGauge = (lastReq.timeSeries || []).find(
      ts =>
        ts.metric?.type ===
        'cloudsql.googleapis.com/client/connector/open_connections'
    );
    const closedCount = (lastReq.timeSeries || []).find(
      ts =>
        ts.metric?.type ===
        'cloudsql.googleapis.com/client/connector/closed_connection_count'
    );
    t.equal(openGauge?.points?.[0].value?.int64Value, 0);
    t.equal(closedCount?.points?.[0].value?.int64Value, 1);
  }
);

t.test(
  'TelemetryManager handles initialize/shutdown race without leaking client',
  async t => {
    let releaseInit!: () => void;
    let initStarted!: () => void;
    const initStartedPromise = new Promise<void>(resolve => {
      initStarted = resolve;
    });
    const initGate = new Promise<void>(resolve => {
      releaseInit = resolve;
    });

    let closeCalls = 0;
    const mgr = new TelemetryManager({
      metricsAuth: makeTestAuth(),
      usedDefaultCredentials: false,
      monitoringClientFactory: () => ({
        async initialize() {
          initStarted();
          await initGate;
        },
        async createServiceTimeSeries() {},
        async close() {
          closeCalls += 1;
        },
      }),
      metadataFetcher: async () => undefined,
    });
    const ensurePromise = mgr.ensureInitialized();
    await initStartedPromise;

    // Concurrent shutdown calls while initialize() is in flight share one promise.
    const s1 = mgr.shutdown();
    const s2 = mgr.shutdown();
    t.equal(s1, s2, 'concurrent shutdown calls return the same promise');
    releaseInit();
    await Promise.all([ensurePromise, s1, s2]);

    t.equal(closeCalls, 1, 'monitoring client closed once on race');

    // Error during client.initialize() also closes the constructed client.
    let errCloseCalls = 0;
    const mgrErr = new TelemetryManager({
      metricsAuth: makeTestAuth(),
      usedDefaultCredentials: false,
      monitoringClientFactory: () => ({
        async initialize() {
          throw new Error('init boom');
        },
        async createServiceTimeSeries() {},
        async close() {
          errCloseCalls += 1;
        },
      }),
      metadataFetcher: async () => undefined,
    });
    await mgrErr.ensureInitialized();
    t.equal(errCloseCalls, 1, 'constructed client closed on init failure');
    await mgrErr.shutdown();

    // Hanging client.initialize() times out promptly even when close() chains
    // onto the stuck initialize() promise (as GAPIC MetricServiceClient does).
    let timeoutCloseCalls = 0;
    const stuckInit = new Promise<void>(() => {});
    const mgrTimeout = new TelemetryManager({
      metricsAuth: makeTestAuth(),
      usedDefaultCredentials: false,
      clientInitTimeoutMs: 25,
      monitoringClientFactory: () => ({
        initialize() {
          return stuckInit;
        },
        async createServiceTimeSeries() {},
        async close() {
          timeoutCloseCalls += 1;
          await stuckInit;
        },
      }),
      metadataFetcher: async () => undefined,
    });
    const keepAlive = setTimeout(() => {}, 1_000);
    const startMs = Date.now();
    try {
      await mgrTimeout.ensureInitialized();
    } finally {
      clearTimeout(keepAlive);
    }
    t.ok(
      Date.now() - startMs < 500,
      'ensureInitialized returns promptly without waiting on stuck close()'
    );
    t.equal(
      timeoutCloseCalls,
      1,
      'hanging client close() kicked off on timeout'
    );
    await mgrTimeout.shutdown();
  }
);

function buildSampleResourceMetrics(pointCount: number): ResourceMetrics {
  const dataPoints = Array.from({length: pointCount}, (_, i) => ({
    attributes: {
      resource_container: 'my-project',
      resource_id: `my-project:inst-${i}`,
      client_uid: 'uid-1',
      application_name: 'app',
      region: 'us-central1',
      client_region: 'us-central1',
      compute_platform: 'gce',
      connector_type: 'nodejs',
      connector_version: '1.13.2',
      database_engine_type: 'postgresql',
      instance_auth_type: 'built_in',
      instance_ip_type: 'public',
      connection_part: '',
      status: 'success',
    },
    startTime: [1700000000, 0] as [number, number],
    endTime: [1700000001, 0] as [number, number],
    value: i + 1,
  }));

  return {
    resource: resourceFromAttributes({
      'gcp.resource_type': MONITORED_RESOURCE,
    }),
    scopeMetrics: [
      {
        scope: {name: 'cloudsql.googleapis.com/client/connector'},
        metrics: [
          {
            descriptor: {
              name: 'open_connection_count',
              type: InstrumentType.COUNTER,
              description: '',
              unit: '1',
              valueType: ValueType.INT,
              advice: {},
            },
            aggregationTemporality: AggregationTemporality.CUMULATIVE,
            dataPointType: DataPointType.SUM,
            isMonotonic: true,
            dataPoints,
          },
        ],
      },
    ],
  };
}

t.test(
  'ServiceTimeSeriesExporter.exportAsync splits batches, handles mid-batch timeout, skips while suspended, and recovers',
  async t => {
    const debugMessages: string[] = [];
    const exporterOpts = {
      maxBatchWrite: 2,
      transientInitialBackoffMs: 30,
      backoffJitter: 0,
      debugFn: (msg: string) => debugMessages.push(msg),
    };

    // 1. Batch splitting (> maxBatchWrite).
    const batchClient = new FakeMonitoringClient();
    const batchExporter = new ServiceTimeSeriesExporter(
      'my-project',
      batchClient,
      '',
      exporterOpts
    );
    await batchExporter.exportAsync(buildSampleResourceMetrics(5), 10_000);
    t.same(
      batchClient.requests.map(r => r.timeSeries?.length),
      [2, 2, 1],
      'splits 5 time series into batches of [2, 2, 1]'
    );

    // 1b. Non-positive maxBatchWrite is clamped to 1 (no infinite loop).
    const clampClient = new FakeMonitoringClient();
    const clampExporter = new ServiceTimeSeriesExporter(
      'my-project',
      clampClient,
      '',
      {maxBatchWrite: 0}
    );
    await clampExporter.exportAsync(buildSampleResourceMetrics(2), 10_000);
    t.same(
      clampClient.requests.map(r => r.timeSeries?.length),
      [1, 1],
      'clamps maxBatchWrite <= 0 to 1'
    );

    // 2. Mid-batch timeout stops remaining batches and sets backoff.
    let timeoutCalls = 0;
    const slowClient: MonitoringClientLike = {
      async createServiceTimeSeries() {
        timeoutCalls += 1;
        await new Promise(resolve => setTimeout(resolve, 40));
      },
      async close() {},
    };
    const timeoutExporter = new ServiceTimeSeriesExporter(
      'my-project',
      slowClient,
      '',
      exporterOpts
    );
    await timeoutExporter.exportAsync(buildSampleResourceMetrics(4), 15);
    t.equal(timeoutCalls, 1, 'stops before second batch after deadline passes');
    t.equal(
      timeoutExporter.getBackoffMsForTests(),
      30,
      'sets transient backoff on mid-batch timeout'
    );

    // 3. suspendedUntil skips exports until backoff elapses, then recovers.
    let callNum = 0;
    const flakyClient: MonitoringClientLike = {
      async createServiceTimeSeries() {
        callNum += 1;
        if (callNum === 1) {
          throw Object.assign(new Error('transient unavailable'), {
            code: grpc.status.UNAVAILABLE,
          });
        }
      },
      async close() {},
    };
    const flakyExporter = new ServiceTimeSeriesExporter(
      'my-project',
      flakyClient,
      '',
      exporterOpts
    );
    const singleMetric = buildSampleResourceMetrics(1);
    await flakyExporter.exportAsync(singleMetric, 10_000);
    t.equal(callNum, 1);
    t.equal(flakyExporter.getBackoffMsForTests(), 30);

    // Immediate retry while suspended is skipped without calling client.
    await flakyExporter.exportAsync(singleMetric, 10_000);
    t.equal(callNum, 1, 'export skipped while suspendedUntil is active');

    // Wait for suspension window to expire, then verify recovery.
    await new Promise(resolve => setTimeout(resolve, 45));
    await flakyExporter.exportAsync(singleMetric, 10_000);
    t.equal(callNum, 2, 'retries export after suspension expires');
    t.equal(
      flakyExporter.getBackoffMsForTests(),
      0,
      'resets backoff to 0 on recovery'
    );
    t.ok(
      debugMessages.some(m => m.includes('export recovered')),
      'logs recovery via debugFn'
    );
  }
);

t.test(
  'SEC-01: refuses export on GCE universe mismatch and credential universe mismatch',
  async t => {
    let factoryCalls = 0;
    const mgrMismatch = new TelemetryManager({
      metricsAuth: makeTestAuth(),
      usedDefaultCredentials: true,
      monitoringClientFactory: () => {
        factoryCalls += 1;
        return new FakeMonitoringClient();
      },
      metadataFetcher: async path => {
        if (path === METADATA_ZONE_PATH) {
          return {statusCode: 200, body: 'projects/123/zones/us-central1-a'};
        }
        if (path === METADATA_UNIVERSE_PATH) {
          return {statusCode: 200, body: 'sovereign.example'};
        }
        return undefined;
      },
    });
    await mgrMismatch.ensureInitialized();
    t.equal(
      factoryCalls,
      0,
      'never constructs Monitoring client on GCE universe mismatch'
    );
    t.ok(
      mgrMismatch.getRecorder('p', 'r', 'i') instanceof NullMetricRecorder,
      'returns NullMetricRecorder on GCE universe mismatch'
    );
    await mgrMismatch.shutdown();

    // GCE metadata 404 on /universe/universe-domain defaults to googleapis.com.
    let okFactoryCalls = 0;
    const mgrLegacyGce = new TelemetryManager({
      metricsAuth: makeTestAuth(),
      usedDefaultCredentials: false,
      monitoringClientFactory: () => {
        okFactoryCalls += 1;
        return new FakeMonitoringClient();
      },
      metadataFetcher: async path => {
        if (path === METADATA_ZONE_PATH) {
          return {statusCode: 200, body: 'projects/123/zones/us-central1-a'};
        }
        if (path === METADATA_UNIVERSE_PATH) {
          return {statusCode: 404};
        }
        return undefined;
      },
    });
    await mgrLegacyGce.ensureInitialized();
    t.equal(
      okFactoryCalls,
      1,
      'allows export when GCE universe-domain returns 404 on default universe'
    );
    await mgrLegacyGce.shutdown();

    // Credential universe mismatch refuses export before constructing client.
    let credMismatchFactoryCalls = 0;
    const mgrCredMismatch = new TelemetryManager({
      metricsAuth: makeTestAuth('other-universe.example'),
      usedDefaultCredentials: false,
      monitoringClientFactory: () => {
        credMismatchFactoryCalls += 1;
        return new FakeMonitoringClient();
      },
      metadataFetcher: async () => undefined,
    });
    await mgrCredMismatch.ensureInitialized();
    t.equal(
      credMismatchFactoryCalls,
      0,
      'never constructs Monitoring client on credential universe mismatch'
    );
    await mgrCredMismatch.shutdown();

    // Empty or whitespace-only authUniverse is rejected (fail-closed).
    for (const blankUniverse of ['', '   ']) {
      let blankCalls = 0;
      const blankAuth = makeTestAuth();
      blankAuth.getUniverseDomain = async () => blankUniverse;
      const mgrBlank = new TelemetryManager({
        metricsAuth: blankAuth,
        usedDefaultCredentials: false,
        monitoringClientFactory: () => {
          blankCalls += 1;
          return new FakeMonitoringClient();
        },
        metadataFetcher: async () => undefined,
      });
      await mgrBlank.ensureInitialized();
      t.equal(
        blankCalls,
        0,
        `refuses export on blank authUniverse "${blankUniverse}"`
      );
      await mgrBlank.shutdown();
    }

    // Compute client fails closed when GCE metadata is unavailable.
    let computeBlockedCalls = 0;
    const computeAuth = new GoogleAuth({authClient: new Compute()});
    const mgrComputeNoMeta = new TelemetryManager({
      metricsAuth: computeAuth,
      usedDefaultCredentials: false,
      monitoringClientFactory: () => {
        computeBlockedCalls += 1;
        return new FakeMonitoringClient();
      },
      metadataFetcher: async () => undefined,
    });
    await mgrComputeNoMeta.ensureInitialized();
    t.equal(
      computeBlockedCalls,
      0,
      'Compute auth fails closed when GCE metadata is unavailable'
    );
    t.ok(
      mgrComputeNoMeta.getRecorder('p', 'r', 'i') instanceof NullMetricRecorder
    );
    await mgrComputeNoMeta.shutdown();

    // Compute client succeeds when GCE metadata verifies matching universe.
    let computeAllowedCalls = 0;
    const mgrComputeWithMeta = new TelemetryManager({
      metricsAuth: new GoogleAuth({authClient: new Compute()}),
      usedDefaultCredentials: false,
      monitoringClientFactory: () => {
        computeAllowedCalls += 1;
        return new FakeMonitoringClient();
      },
      metadataFetcher: async path => {
        if (path === METADATA_ZONE_PATH) {
          return {statusCode: 200, body: 'projects/123/zones/us-central1-a'};
        }
        if (path === METADATA_UNIVERSE_PATH) {
          return {statusCode: 200, body: 'googleapis.com'};
        }
        return undefined;
      },
    });
    await mgrComputeWithMeta.ensureInitialized();
    t.equal(
      computeAllowedCalls,
      1,
      'Compute auth allowed when GCE metadata universe matches'
    );
    await mgrComputeWithMeta.shutdown();

    // Transient /instance/zone failures are NOT permanently cached; definitive
    // 200 and 404 responses ARE cached process-wide.
    resetMetadataCacheForTests();
    t.teardown(() => resetMetadataCacheForTests());
    let zoneProbes = 0;
    const flakyFetcher = async (path: string) => {
      if (path === METADATA_ZONE_PATH) {
        zoneProbes += 1;
        if (zoneProbes === 1) {
          return undefined; // transient timeout / 5xx
        }
        return {statusCode: 200, body: 'projects/123/zones/us-central1-a'};
      }
      if (path === METADATA_UNIVERSE_PATH) {
        return {statusCode: 200, body: 'googleapis.com'};
      }
      return undefined;
    };
    const first = await getGceMetadataForTests(flakyFetcher, 100);
    t.equal(first.onGce, false, 'transient failure returns onGce: false');
    const second = await getGceMetadataForTests(flakyFetcher, 100);
    t.equal(second.onGce, true, 'retries after transient failure');
    t.equal(second.universeDomain, 'googleapis.com');
    const third = await getGceMetadataForTests(flakyFetcher, 100);
    t.equal(third.onGce, true);
    t.equal(zoneProbes, 2, 'definitive 200 result is cached across calls');

    resetMetadataCacheForTests();
    let notFoundProbes = 0;
    const notFoundFetcher = async () => {
      notFoundProbes += 1;
      return {statusCode: 404};
    };
    await getGceMetadataForTests(notFoundFetcher, 100);
    await getGceMetadataForTests(notFoundFetcher, 100);
    t.equal(notFoundProbes, 1, 'definitive 404 response is cached');
  }
);

t.test(
  'SEC-06, SEC-08, SEC-09: strict endpoint checks, log sanitization, region validation, overflow filter, and caps',
  async t => {
    // SEC-06: strict HTTPS host validation.
    t.equal(
      isDefaultUniverseEndpoint('https://sqladmin.googleapis.com:443'),
      true
    );
    t.equal(
      isDefaultUniverseEndpoint('https://sqladmin.googleapis.com/'),
      true
    );
    t.equal(
      isDefaultUniverseEndpoint('https://sqladmin.googleapis.com.'),
      true
    );
    t.equal(isDefaultUniverseEndpoint('//sqladmin.googleapis.com'), false);
    t.equal(
      isDefaultUniverseEndpoint('https:///sqladmin.googleapis.com'),
      false
    );
    t.equal(
      isDefaultUniverseEndpoint('https://@sqladmin.googleapis.com'),
      false
    );
    t.equal(
      isDefaultUniverseEndpoint('https://sqladmin.googleapis.com/path?q=1'),
      false
    );
    t.equal(
      isDefaultUniverseEndpoint('https://sqladmin.googleapis.com#frag'),
      false
    );
    t.equal(isDefaultUniverseEndpoint('https://.googleapis.com'), false);
    t.equal(
      isDefaultUniverseEndpoint('https://sqladmin.googleapis.com..'),
      false
    );
    t.equal(isDefaultUniverseEndpoint('http://sqladmin.googleapis.com'), false);
    t.equal(
      isDefaultUniverseEndpoint('https://sqladmin.googleapis.com:8443'),
      false
    );
    t.equal(
      isDefaultUniverseEndpoint('https://user@sqladmin.googleapis.com'),
      false
    );
    t.equal(
      isDefaultUniverseEndpoint(
        'https://evil.example\\@sqladmin.googleapis.com'
      ),
      false
    );
    t.equal(
      isDefaultUniverseEndpoint('https://sqladmin.googleapis.com\n'),
      false
    );
    t.equal(
      isDefaultUniverseEndpoint('https://sqladmin.googleapis.com '),
      false
    );

    // SEC-08: log sanitization and client_region validation.
    t.equal(
      sanitizeLogValue('bad\x1b[31mred\x1b[0m\r\nline2\x00end'),
      'badred line2end'
    );
    const sanitizedHint = formatRemediationHint(
      Object.assign(new Error('API disabled'), {
        code: grpc.status.PERMISSION_DENIED,
        statusDetails: [
          {
            reason: 'SERVICE_DISABLED',
            metadata: {containerInfo: 'proj\x1b[31m\r\ninjected'},
          },
        ],
      }),
      'p1\nforged',
      'sa\x1b[2J@example.com'
    );
    t.notOk(sanitizedHint.includes('\x1b'));
    t.notOk(sanitizedHint.includes('\n'));
    t.notOk(sanitizedHint.includes('\r'));
    t.ok(sanitizedHint.includes('proj injected'));

    t.equal(
      parseClientRegionFromZone('projects/123/zones/us-central1-a'),
      'us-central1'
    );
    t.equal(
      parseClientRegionFromZone('projects/123/zones/invalid_region!-a'),
      UNKNOWN_VALUE
    );
    t.equal(
      parseClientRegionFromZone(`projects/123/zones/${'a'.repeat(70)}-a`),
      UNKNOWN_VALUE
    );

    // SEC-09: ipTypeValue bounded cardinality.
    t.equal(ipTypeValue('UNRECOGNIZED_CUSTOM_TYPE'), UNKNOWN_VALUE);

    // SEC-09: overflow filtering, missing resource_id filtering, and label allowlist.
    const filterClient = new FakeMonitoringClient();
    const filterExporter = new ServiceTimeSeriesExporter(
      'my-project',
      filterClient
    );
    const metrics = buildSampleResourceMetrics(1);
    const basePoint = metrics.scopeMetrics[0].metrics[0].dataPoints[0];
    (
      metrics.scopeMetrics[0].metrics[0].dataPoints as Array<typeof basePoint>
    ).push(
      {
        ...basePoint,
        attributes: {
          ...basePoint.attributes,
          'otel.metric.overflow': true,
        },
      },
      {
        ...basePoint,
        attributes: {
          ...basePoint.attributes,
          resource_id: '',
        },
      }
    );
    (basePoint.attributes as Record<string, unknown>)['unexpected_label'] =
      'drop-me';

    await filterExporter.exportAsync(metrics, 10_000);
    t.equal(filterClient.requests.length, 1);
    t.equal(
      filterClient.requests[0].timeSeries?.length,
      1,
      'drops overflow and empty resource_id points'
    );
    t.equal(
      filterClient.requests[0].timeSeries?.[0].metric?.labels?.[
        'unexpected_label'
      ],
      undefined,
      'strips unknown metric labels not in allowlist'
    );

    // SEC-09: project provider cap.
    const capClient = new FakeMonitoringClient();
    const capMgr = new TelemetryManager({
      metricsAuth: makeTestAuth(),
      usedDefaultCredentials: false,
      monitoringClientFactory: () => capClient,
      metadataFetcher: async () => undefined,
    });
    await capMgr.ensureInitialized();
    for (let i = 0; i < MAX_PROJECT_PROVIDERS; i++) {
      const rec = capMgr.getRecorder(`proj-${i}`, 'us-central1', 'inst');
      t.notOk(rec instanceof NullMetricRecorder);
    }
    const overCap = capMgr.getRecorder('proj-over-cap', 'us-central1', 'inst');
    t.ok(
      overCap instanceof NullMetricRecorder,
      'returns NullMetricRecorder once project provider cap is reached'
    );
    await capMgr.shutdown();
  }
);

t.test(
  'SEC-07: queryMetadataHttp enforces flavor, status, 4 KiB cap, and timeout over loopback',
  async t => {
    const server = http.createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, {'Metadata-Flavor': 'Google'});
        res.end('projects/123/zones/us-central1-a\n');
      } else if (req.url === '/not-found') {
        res.writeHead(404, {'Metadata-Flavor': 'Google'});
        res.end('not found');
      } else if (req.url === '/redirect') {
        res.writeHead(302, {
          'Metadata-Flavor': 'Google',
          Location: 'http://127.0.0.1/ok',
        });
        res.end();
      } else if (req.url === '/no-flavor') {
        res.writeHead(200);
        res.end('spoofed');
      } else if (req.url === '/huge') {
        res.writeHead(200, {'Metadata-Flavor': 'Google'});
        res.end('x'.repeat(8192));
      } else if (req.url === '/slow') {
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, {'Metadata-Flavor': 'Google'});
            res.end('too-late');
          }
        }, 250).unref();
      }
    });
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', resolve);
    });
    t.teardown(() => {
      server.close();
    });
    const port = (server.address() as AddressInfo).port;

    t.same(await queryMetadataHttp('/ok', 1000, '127.0.0.1', port), {
      statusCode: 200,
      body: 'projects/123/zones/us-central1-a',
    });
    t.same(await queryMetadataHttp('/not-found', 1000, '127.0.0.1', port), {
      statusCode: 404,
    });
    t.equal(
      await queryMetadataHttp('/redirect', 1000, '127.0.0.1', port),
      undefined,
      'rejects 302 redirect'
    );
    t.equal(
      await queryMetadataHttp('/no-flavor', 1000, '127.0.0.1', port),
      undefined,
      'rejects missing Metadata-Flavor header'
    );
    t.equal(
      await queryMetadataHttp('/huge', 1000, '127.0.0.1', port),
      undefined,
      'rejects body exceeding 4 KiB cap'
    );
    t.equal(
      await queryMetadataHttp('/slow', 30, '127.0.0.1', port),
      undefined,
      'enforces wall-clock timeout'
    );
  }
);

t.test(
  'createIsolatedMetricsAuth delegates getRequestHeaders and cumulativeInterval advances endTime',
  async t => {
    let seenUrl: string | undefined;
    class HeaderAuthClient extends AuthClient {
      async getAccessToken() {
        return {token: 'tok-123', res: null};
      }
      async getRequestHeaders(url?: string) {
        seenUrl = url;
        return new Headers({Authorization: 'Bearer tok-123'});
      }
      async request(): Promise<never> {
        throw new Error('unexpected');
      }
    }
    const authClient = new HeaderAuthClient();
    const googleAuth = new GoogleAuth({authClient});
    const isolated = createIsolatedMetricsAuth(googleAuth);

    // Simulate MetricServiceClient mutating the adapter.
    isolated.defaultServicePath = 'monitoring.googleapis.com';
    isolated.useJWTAccessWithScope = true;
    isolated.defaultScopes = [MONITORING_WRITE_SCOPE];

    const wrappedClient = await isolated.getClient();
    const headers = await wrappedClient.getRequestHeaders(
      'https://monitoring.googleapis.com/v3'
    );
    t.equal(seenUrl, 'https://monitoring.googleapis.com/v3');
    t.equal(headers.get('authorization'), 'Bearer tok-123');
    t.equal(googleAuth.defaultServicePath, undefined);
    t.equal(googleAuth.useJWTAccessWithScope, undefined);
    t.equal(googleAuth.defaultScopes, undefined);

    // cumulativeInterval keeps startTime constant and advances endTime by 1ms
    // (including nanosecond rollover across a second boundary).
    t.same(cumulativeInterval([1700000000, 500_000], [1700000000, 500_000]), {
      startTime: {seconds: 1700000000, nanos: 500_000},
      endTime: {seconds: 1700000000, nanos: 1_500_000},
    });
    t.same(
      cumulativeInterval([1700000000, 999_500_000], [1700000000, 999_500_000]),
      {
        startTime: {seconds: 1700000000, nanos: 999_500_000},
        endTime: {seconds: 1700000001, nanos: 500_000},
      }
    );
  }
);
