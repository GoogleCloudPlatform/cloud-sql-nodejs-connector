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
import {GoogleAuth, JWT} from 'google-auth-library';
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
  detectComputePlatformFromEnv,
  detectDatabaseEngineType,
  formatRemediationHint,
  ipTypeValue,
  isDefaultUniverseEndpoint,
  MONITORED_RESOURCE,
  MONITORING_WRITE_SCOPE,
  MonitoringClientLike,
  parseClientRegionFromZone,
  parseComputePlatform,
  PART_CLIENT_TO_PROXY,
  resetPermanentErrorWarningForTests,
  ServiceTimeSeriesExporter,
  STATUS_API_CALL_FAILED,
  STATUS_AUTH_ERROR,
  STATUS_DNS_LOOKUP_ERROR,
  STATUS_REFRESH_FAILED_ERROR,
  STATUS_RESOURCE_EXHAUSTED,
  STATUS_UNKNOWN_ERROR,
  STATUS_USER_ERROR,
  telemetryConfig,
  TelemetryManager,
  TelemetryProvider,
  UNKNOWN_VALUE,
} from '../src/telemetry';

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
    const prevWarn = telemetryConfig.warnFn;
    telemetryConfig.warnFn = (msg: string) => warnings.push(msg);
    t.teardown(() => {
      telemetryConfig.warnFn = prevWarn;
      resetPermanentErrorWarningForTests();
    });

    const client = new FakeMonitoringClient();
    const exporter = new ServiceTimeSeriesExporter(
      'my-project',
      client,
      'sa@my-project.iam.gserviceaccount.com'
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
      exporter.getBackoffMsForTests() >=
        telemetryConfig.permanentInitialBackoffMs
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
    const prevFactory = telemetryConfig.monitoringClientFactory;
    const prevMeta = telemetryConfig.metadataFetcher;
    telemetryConfig.monitoringClientFactory = undefined;
    telemetryConfig.metadataFetcher = async () => undefined;
    t.teardown(() => {
      telemetryConfig.monitoringClientFactory = prevFactory;
      telemetryConfig.metadataFetcher = prevMeta;
    });

    const callerJwt = new JWT({
      email: 'test@example.iam.gserviceaccount.com',
      key: 'not-used-in-init',
    });
    const callerAuth = new GoogleAuth({authClient: callerJwt});

    const mgr1 = new TelemetryManager({
      metricsAuth: callerAuth,
      usedDefaultCredentials: false,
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
    const prevFactory = telemetryConfig.monitoringClientFactory;
    const prevMeta = telemetryConfig.metadataFetcher;
    const prevCreds = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

    let capturedOpts: Record<string, unknown> | undefined;
    const fetchedUrls: string[] = [];
    const client = new FakeMonitoringClient();
    telemetryConfig.monitoringClientFactory = opts => {
      capturedOpts = opts;
      return client;
    };
    telemetryConfig.metadataFetcher = async url => {
      fetchedUrls.push(url);
      return undefined;
    };
    t.teardown(() => {
      telemetryConfig.monitoringClientFactory = prevFactory;
      telemetryConfig.metadataFetcher = prevMeta;
      if (prevCreds === undefined) {
        delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      } else {
        process.env.GOOGLE_APPLICATION_CREDENTIALS = prevCreds;
      }
    });

    const mgr = new TelemetryManager({
      metricsAuth: new GoogleAuth(),
      usedDefaultCredentials: true,
      userAgent: 'custom-app/1.0',
    });
    await mgr.ensureInitialized();
    await mgr.shutdown();

    t.equal(capturedOpts?.libName, 'cloud-sql-nodejs-connector');
    t.equal(capturedOpts?.libVersion, CONNECTOR_VERSION);
    t.equal(capturedOpts?.['grpc.primary_user_agent'], 'custom-app/1.0');
    t.equal(
      fetchedUrls.length,
      1,
      'only zone metadata queried when off-GCP (email metadata skipped)'
    );
    t.ok(fetchedUrls[0].endsWith('/instance/zone'));
  }
);

t.test(
  'immutable recorder on database_engine_type upgrade keeps open_connections balanced',
  async t => {
    const prevFactory = telemetryConfig.monitoringClientFactory;
    const prevMeta = telemetryConfig.metadataFetcher;
    const client = new FakeMonitoringClient();
    telemetryConfig.monitoringClientFactory = () => client;
    telemetryConfig.metadataFetcher = async () => undefined;
    t.teardown(() => {
      telemetryConfig.monitoringClientFactory = prevFactory;
      telemetryConfig.metadataFetcher = prevMeta;
    });

    const mgr = new TelemetryManager({
      metricsAuth: new GoogleAuth(),
      usedDefaultCredentials: false,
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
    const prevFactory = telemetryConfig.monitoringClientFactory;
    const prevMeta = telemetryConfig.metadataFetcher;
    let releaseInit!: () => void;
    let initStarted!: () => void;
    const initStartedPromise = new Promise<void>(resolve => {
      initStarted = resolve;
    });
    const initGate = new Promise<void>(resolve => {
      releaseInit = resolve;
    });

    let closeCalls = 0;
    telemetryConfig.monitoringClientFactory = () => ({
      async initialize() {
        initStarted();
        await initGate;
      },
      async createServiceTimeSeries() {},
      async close() {
        closeCalls += 1;
      },
    });
    telemetryConfig.metadataFetcher = async () => undefined;
    t.teardown(() => {
      telemetryConfig.monitoringClientFactory = prevFactory;
      telemetryConfig.metadataFetcher = prevMeta;
    });

    const mgr = new TelemetryManager({
      metricsAuth: new GoogleAuth(),
      usedDefaultCredentials: false,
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
    telemetryConfig.monitoringClientFactory = () => ({
      async initialize() {
        throw new Error('init boom');
      },
      async createServiceTimeSeries() {},
      async close() {
        errCloseCalls += 1;
      },
    });
    const mgrErr = new TelemetryManager({
      metricsAuth: new GoogleAuth(),
      usedDefaultCredentials: false,
    });
    await mgrErr.ensureInitialized();
    t.equal(errCloseCalls, 1, 'constructed client closed on init failure');
    await mgrErr.shutdown();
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
    const prevMaxBatch = telemetryConfig.maxBatchWrite;
    const prevTransientInitial = telemetryConfig.transientInitialBackoffMs;
    const prevJitter = telemetryConfig.backoffJitter;
    const prevDebug = telemetryConfig.debugFn;
    const debugMessages: string[] = [];
    telemetryConfig.maxBatchWrite = 2;
    telemetryConfig.transientInitialBackoffMs = 30;
    telemetryConfig.backoffJitter = 0;
    telemetryConfig.debugFn = (msg: string) => debugMessages.push(msg);
    t.teardown(() => {
      telemetryConfig.maxBatchWrite = prevMaxBatch;
      telemetryConfig.transientInitialBackoffMs = prevTransientInitial;
      telemetryConfig.backoffJitter = prevJitter;
      telemetryConfig.debugFn = prevDebug;
    });

    // 1. Batch splitting (> maxBatchWrite).
    const batchClient = new FakeMonitoringClient();
    const batchExporter = new ServiceTimeSeriesExporter(
      'my-project',
      batchClient
    );
    await batchExporter.exportAsync(buildSampleResourceMetrics(5), 10_000);
    t.same(
      batchClient.requests.map(r => r.timeSeries?.length),
      [2, 2, 1],
      'splits 5 time series into batches of [2, 2, 1]'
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
      slowClient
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
      flakyClient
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
