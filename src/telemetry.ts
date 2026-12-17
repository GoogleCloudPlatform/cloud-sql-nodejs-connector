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

import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {debuglog} from 'node:util';
import * as grpc from '@grpc/grpc-js';
import type {MetricServiceClient, protos} from '@google-cloud/monitoring';
import {Counter, Histogram, UpDownCounter, ValueType} from '@opentelemetry/api';
import {resourceFromAttributes} from '@opentelemetry/resources';
import {
  AggregationTemporality,
  AggregationType,
  DataPointType,
  InstrumentType,
  MeterProvider,
  MetricReader,
  PushMetricExporter,
  ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import {AuthClient, GoogleAuth} from 'google-auth-library';
import {AuthTypes} from './auth-types';
import {CloudSQLConnectorError} from './errors';
import {IpAddressTypes} from './ip-addresses';
import {CONNECTOR_VERSION} from './sqladmin-fetcher';

const debug = debuglog('cloud-sql-connector:telemetry');

export const DEFAULT_UNIVERSE_DOMAIN = 'googleapis.com';
export const MONITORING_WRITE_SCOPE =
  'https://www.googleapis.com/auth/monitoring.write';

const METER_NAME = 'cloudsql.googleapis.com/client/connector';
const METRIC_PREFIX = 'cloudsql.googleapis.com/client/connector';
export const MONITORED_RESOURCE = 'cloudsql.googleapis.com/InstanceClient';

const OPEN_CONNECTION_COUNT = 'open_connection_count';
const CONNECT_LATENCIES = 'connect_latencies';
const OPEN_CONNECTIONS = 'open_connections';
const CLOSED_CONNECTION_COUNT = 'closed_connection_count';
const CONNECTION_DURATIONS = 'connection_durations';

const EXPORTED_METRIC_TYPES = new Set([
  `${METRIC_PREFIX}/${OPEN_CONNECTION_COUNT}`,
  `${METRIC_PREFIX}/${CONNECT_LATENCIES}`,
  `${METRIC_PREFIX}/${OPEN_CONNECTIONS}`,
  `${METRIC_PREFIX}/${CLOSED_CONNECTION_COUNT}`,
  `${METRIC_PREFIX}/${CONNECTION_DURATIONS}`,
]);

const METRIC_KIND_GAUGE: protos.google.api.MetricDescriptor.MetricKind = 1;
const METRIC_KIND_CUMULATIVE: protos.google.api.MetricDescriptor.MetricKind = 3;

const RESOURCE_TYPE_KEY = 'gcp.resource_type';
const RESOURCE_CONTAINER = 'resource_container';
const RESOURCE_ID = 'resource_id';
const CLIENT_UID = 'client_uid';
const APPLICATION_NAME = 'application_name';
const REGION = 'region';
const CLIENT_REGION = 'client_region';
const COMPUTE_PLATFORM = 'compute_platform';
const CONNECTOR_TYPE = 'connector_type';
const CONNECTOR_VERSION_KEY = 'connector_version';
const DATABASE_ENGINE_TYPE = 'database_engine_type';

const RESOURCE_LABEL_KEYS = new Set([
  RESOURCE_CONTAINER,
  RESOURCE_ID,
  CLIENT_UID,
  APPLICATION_NAME,
  REGION,
  CLIENT_REGION,
  COMPUTE_PLATFORM,
  CONNECTOR_TYPE,
  CONNECTOR_VERSION_KEY,
  DATABASE_ENGINE_TYPE,
]);

const INSTANCE_AUTH_TYPE = 'instance_auth_type';
const INSTANCE_IP_TYPE = 'instance_ip_type';
const CONNECTION_PART = 'connection_part';
const STATUS = 'status';

export const UNKNOWN_VALUE = 'unknown';
export const CONNECT_SUCCESS = 'success';
export const CONNECT_ERROR = 'error';

export const PART_CLIENT_TO_PROXY = 'client_to_proxy';
export const PART_PROXY_TO_SERVER = 'proxy_to_server';

export const STATUS_USER_ERROR = 'user_error';
export const STATUS_AUTH_ERROR = 'auth_error';
export const STATUS_REFRESH_FAILED_ERROR = 'refresh_failed_error';
export const STATUS_DNS_LOOKUP_ERROR = 'dns_lookup_error';
export const STATUS_RESOURCE_EXHAUSTED = 'resource_exhausted';
export const STATUS_API_CALL_FAILED = 'api_call_failed';
export const STATUS_UNKNOWN_ERROR = 'unknown_error';

export enum ComputePlatform {
  GCE = 'gce',
  GKE = 'gke',
  CLOUD_RUN = 'cloud_run',
  APP_ENGINE = 'app_engine',
  CLOUD_FUNCTIONS = 'cloud_functions',
  AI_STUDIO = 'ai_studio',
}

const VALID_COMPUTE_PLATFORMS: readonly ComputePlatform[] = [
  ComputePlatform.GCE,
  ComputePlatform.GKE,
  ComputePlatform.CLOUD_RUN,
  ComputePlatform.APP_ENGINE,
  ComputePlatform.CLOUD_FUNCTIONS,
  ComputePlatform.AI_STUDIO,
];

export function parseComputePlatform(value: string): ComputePlatform {
  const normalized = value.trim().toLowerCase();
  for (const platform of VALID_COMPUTE_PLATFORMS) {
    if (platform === normalized) {
      return platform;
    }
  }
  throw new CloudSQLConnectorError({
    message: `Invalid computePlatform "${value}". Valid values are: ${VALID_COMPUTE_PLATFORMS.join(
      ', '
    )}.`,
    code: 'EINVALIDOPTION',
  });
}

function exponentialBuckets(lo: number, hi: number, n: number): number[] {
  const step = Math.log2(hi / lo) / (n - 1);
  const buckets: number[] = [];
  for (let i = 0; i < n; i++) {
    buckets.push(lo * Math.pow(2, step * i));
  }
  buckets[0] = lo;
  buckets[n - 1] = hi;
  return buckets;
}

export const CONNECT_LATENCY_BUCKETS_MS = exponentialBuckets(1, 300_000, 20);
export const CONNECTION_DURATION_BUCKETS_S = exponentialBuckets(
  0.1,
  86_400,
  50
);

export interface TelemetryConfig {
  exportIntervalMs: number;
  exportTimeoutMs: number;
  shutdownTimeoutMs: number;
  metadataTimeoutMs: number;
  permanentInitialBackoffMs: number;
  permanentMaxBackoffMs: number;
  transientInitialBackoffMs: number;
  transientMaxBackoffMs: number;
  backoffJitter: number;
  maxBatchWrite: number;
  warnFn: (msg: string) => void;
  debugFn: (msg: string) => void;
  monitoringClientFactory?: (
    opts: Record<string, unknown>
  ) => MonitoringClientLike;
  metadataFetcher?: (
    url: string,
    timeoutMs: number
  ) => Promise<string | undefined>;
}

const TELEMETRY_CONFIG_SYMBOL = Symbol.for(
  '@google-cloud/cloud-sql-connector.telemetryConfig'
);

const globalRegistry = globalThis as Record<
  symbol,
  TelemetryConfig | undefined
>;

export const telemetryConfig: TelemetryConfig =
  globalRegistry[TELEMETRY_CONFIG_SYMBOL] ??
  (globalRegistry[TELEMETRY_CONFIG_SYMBOL] = {
    exportIntervalMs: 60_000,
    exportTimeoutMs: 10_000,
    shutdownTimeoutMs: 3_000,
    metadataTimeoutMs: 2_000,
    permanentInitialBackoffMs: 10 * 60 * 1000,
    permanentMaxBackoffMs: 60 * 60 * 1000,
    transientInitialBackoffMs: 2 * 60 * 1000,
    transientMaxBackoffMs: 16 * 60 * 1000,
    backoffJitter: 0.2,
    maxBatchWrite: 200,
    warnFn: (msg: string) => console.warn(msg),
    debugFn: (msg: string) => debug(msg),
    monitoringClientFactory: undefined,
    metadataFetcher: undefined,
  });

let permanentErrorWarned = false;

export function resetPermanentErrorWarningForTests(): void {
  permanentErrorWarned = false;
}

export interface MonitoringClientLike {
  initialize?: () => Promise<unknown>;
  createServiceTimeSeries(
    request: protos.google.monitoring.v3.ICreateTimeSeriesRequest,
    options?: {timeout?: number}
  ): Promise<unknown>;
  close(): Promise<void> | void;
}

export function isDefaultUniverseEndpoint(endpoint?: string): boolean {
  if (!endpoint) {
    return true;
  }
  try {
    const parsed = new URL(
      endpoint.includes('://') ? endpoint : `https://${endpoint}`
    );
    const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
    return (
      host === DEFAULT_UNIVERSE_DOMAIN ||
      host.endsWith(`.${DEFAULT_UNIVERSE_DOMAIN}`)
    );
  } catch {
    return false;
  }
}

export function authTypeValue(authType?: AuthTypes | string): string {
  return authType === AuthTypes.IAM ? 'iam' : 'built_in';
}

export function ipTypeValue(ipType?: IpAddressTypes | string): string {
  if (!ipType) {
    return UNKNOWN_VALUE;
  }
  const upper = String(ipType).trim().toUpperCase();
  if (upper === 'PUBLIC' || upper === 'PRIMARY') {
    return 'public';
  }
  if (upper === 'PRIVATE') {
    return 'private';
  }
  if (upper === 'PSC') {
    return 'psc';
  }
  if (upper === 'AUTO' || upper === 'AUTOIP') {
    return 'auto';
  }
  if (upper === 'SQL_DATA' || upper === 'SQLDATA') {
    return 'sql_data';
  }
  return upper.toLowerCase();
}

export function detectDatabaseEngineType(dbVersion?: string): string {
  if (!dbVersion) {
    return UNKNOWN_VALUE;
  }
  if (dbVersion.startsWith('MYSQL')) {
    return 'mysql';
  }
  if (dbVersion.startsWith('POSTGRES')) {
    return 'postgresql';
  }
  if (dbVersion.startsWith('SQLSERVER')) {
    return 'sqlserver';
  }
  return UNKNOWN_VALUE;
}

const METADATA_ZONE_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/zone';
const METADATA_EMAIL_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email';
const MAX_METADATA_BODY_BYTES = 4096;

async function queryMetadata(url: string): Promise<string | undefined> {
  if (telemetryConfig.metadataFetcher) {
    return telemetryConfig.metadataFetcher(
      url,
      telemetryConfig.metadataTimeoutMs
    );
  }
  try {
    const resp = await fetch(url, {
      headers: {'Metadata-Flavor': 'Google'},
      redirect: 'error',
      signal: AbortSignal.timeout(telemetryConfig.metadataTimeoutMs),
    });
    if (!resp.ok || resp.headers.get('metadata-flavor') !== 'Google') {
      void resp.body?.cancel();
      return undefined;
    }
    const reader = resp.body?.getReader();
    if (!reader) {
      const text = await resp.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_METADATA_BODY_BYTES) {
        return undefined;
      }
      return text.trim();
    }
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_METADATA_BODY_BYTES) {
          await reader.cancel();
          return undefined;
        }
        chunks.push(value);
      }
    }
    return Buffer.concat(chunks).toString('utf8').trim();
  } catch {
    // Off-GCP or metadata unreachable.
  }
  return undefined;
}

export function parseClientRegionFromZone(zoneText?: string): string {
  if (!zoneText) {
    return UNKNOWN_VALUE;
  }
  const zone = zoneText.split('/').pop() || '';
  if (!zone) {
    return UNKNOWN_VALUE;
  }
  const lastDash = zone.lastIndexOf('-');
  if (lastDash > 0) {
    return zone.slice(0, lastDash).toLowerCase();
  }
  return zone.toLowerCase();
}

export function detectComputePlatformFromEnv(onGce: boolean): string {
  if (process.env.KUBERNETES_SERVICE_HOST) {
    return ComputePlatform.GKE;
  }
  if (process.env.K_SERVICE) {
    return ComputePlatform.CLOUD_RUN;
  }
  if (process.env.GAE_SERVICE) {
    return ComputePlatform.APP_ENGINE;
  }
  if (process.env.FUNCTION_NAME) {
    return ComputePlatform.CLOUD_FUNCTIONS;
  }
  if (onGce) {
    return ComputePlatform.GCE;
  }
  return UNKNOWN_VALUE;
}

async function detectPrincipal(
  usedDefaultCredentials: boolean,
  onGce: boolean
): Promise<string> {
  if (!usedDefaultCredentials) {
    return '';
  }
  try {
    const credsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    if (credsPath) {
      const content = await readFile(credsPath, 'utf8');
      const parsed = JSON.parse(content) as {
        client_email?: unknown;
      };
      if (typeof parsed.client_email === 'string' && parsed.client_email) {
        return parsed.client_email;
      }
      return '';
    }
    if (!onGce) {
      return '';
    }
    const email = await queryMetadata(METADATA_EMAIL_URL);
    if (email) {
      return email;
    }
  } catch {
    // Best effort only.
  }
  return '';
}

export interface MetricAttributes {
  authType?: AuthTypes | string;
  ipType?: IpAddressTypes | string;
  dialStatus?: string;
  connectionPart?: string;
  attemptStatus?: string;
}

interface ErrorLike {
  code?: unknown;
  status?: unknown;
  reason?: unknown;
  errorInfoMetadata?: Record<string, unknown>;
  statusDetails?: unknown[];
  response?: {status?: unknown; data?: unknown};
  errors?: unknown[];
  cause?: unknown;
  message?: unknown;
}

function collectErrorChain(err: unknown): ErrorLike[] {
  const chain: ErrorLike[] = [];
  const seen = new Set<unknown>();
  const queue: unknown[] = [err];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) {
      continue;
    }
    seen.add(cur);
    const e = cur as ErrorLike;
    chain.push(e);
    if (Array.isArray(e.errors)) {
      for (const nested of e.errors) {
        queue.push(nested);
      }
    }
    if (e.cause) {
      queue.push(e.cause);
    }
  }
  return chain;
}

function extractGrpcCode(err: unknown): number | undefined {
  for (const e of collectErrorChain(err)) {
    if (typeof e.code === 'number' && e.code >= 0 && e.code <= 16) {
      return e.code;
    }
  }
  return undefined;
}

function extractHttpStatus(err: unknown): number | undefined {
  for (const e of collectErrorChain(err)) {
    if (typeof e.status === 'number' && e.status >= 100 && e.status <= 599) {
      return e.status;
    }
    if (
      e.response &&
      typeof e.response.status === 'number' &&
      e.response.status >= 100 &&
      e.response.status <= 599
    ) {
      return e.response.status;
    }
  }
  return undefined;
}

function errorMessageText(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err ?? '');
}

const USER_ERROR_CODES = new Set([
  'EINVALIDOPTION',
  'ENOIAM',
  'ENOCONNECTIONNAME',
  'EBADCONNECTIONNAME',
  'EBADINSTANCECONNECTIONNAME',
  'ENOSQLADMINIPADDRESS',
  'ENOPUBLICSQLADMINIPADDRESS',
  'ENOPRIVATESQLADMINIPADDRESS',
  'ENOPSCSQLADMINIPADDRESS',
  'ERRCLOSED',
  'EBADINSTANCEINFO',
  'ESQLDATANOTSTARTED',
]);

const DNS_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENODATA',
  'ESERVFAIL',
  'EREFUSED',
  'EBADDOMAINNAME',
  'EDNSLOOP',
  'EDOMAINNAMELOOKUPFAILED',
  'ECNAMELOOPLIMITEXCEEDED',
  'ENOPPSCVALIDTXT',
]);

const REFRESH_ERROR_CODES = new Set([
  'ENOSQLADMIN',
  'ENOSQLADMINREGION',
  'EBADSQLADMINREGION',
  'ENOSQLADMINEPH',
  'ENOACCESSTOKEN',
  'ENOSQLADMINRESOLVE',
  'EPARSESQLADMINEPH',
  'ENOINSTANCEINFO',
]);

const RATE_LIMIT_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'quotaExceeded',
]);

function extractErrorReasons(err: ErrorLike): string[] {
  const reasons: string[] = [];
  if (typeof err.reason === 'string') {
    reasons.push(err.reason);
  }
  const data = err.response?.data as
    {error?: {errors?: Array<{reason?: unknown}>}} | undefined;
  if (Array.isArray(data?.error?.errors)) {
    for (const item of data.error.errors) {
      if (typeof item?.reason === 'string') {
        reasons.push(item.reason);
      }
    }
  }
  return reasons;
}

export function classifyDialError(
  err: unknown,
  isRefresh = false
): [string, string] {
  if (!err) {
    return ['', CONNECT_SUCCESS];
  }
  const chain = collectErrorChain(err);

  // 1. Explicit connector resource exhaustion / cooldown error.
  for (const e of chain) {
    if (e.code === 'ERESOURCEEXHAUSTED') {
      return [PART_CLIENT_TO_PROXY, STATUS_RESOURCE_EXHAUSTED];
    }
  }

  // 2. gRPC status codes.
  const grpcCode = extractGrpcCode(err);
  if (grpcCode !== undefined) {
    if (grpcCode === grpc.status.RESOURCE_EXHAUSTED) {
      return [PART_CLIENT_TO_PROXY, STATUS_RESOURCE_EXHAUSTED];
    }
    if (
      grpcCode === grpc.status.PERMISSION_DENIED ||
      grpcCode === grpc.status.UNAUTHENTICATED
    ) {
      return [PART_CLIENT_TO_PROXY, STATUS_AUTH_ERROR];
    }
    if (
      grpcCode === grpc.status.INVALID_ARGUMENT ||
      grpcCode === grpc.status.NOT_FOUND ||
      grpcCode === grpc.status.ALREADY_EXISTS ||
      grpcCode === grpc.status.FAILED_PRECONDITION ||
      grpcCode === grpc.status.ABORTED ||
      grpcCode === grpc.status.OUT_OF_RANGE ||
      grpcCode === grpc.status.UNIMPLEMENTED ||
      grpcCode === grpc.status.INTERNAL ||
      grpcCode === grpc.status.UNAVAILABLE ||
      grpcCode === grpc.status.DATA_LOSS ||
      grpcCode === grpc.status.DEADLINE_EXCEEDED
    ) {
      return [PART_CLIENT_TO_PROXY, STATUS_API_CALL_FAILED];
    }
  }

  // 3. HTTP status errors (SQL Admin API / OAuth).
  const httpStatus = extractHttpStatus(err);
  const fullText = chain.map(e => String(e.message ?? '')).join(' ');
  const reasons = chain.flatMap(extractErrorReasons);
  if (httpStatus !== undefined) {
    if (
      httpStatus === 429 ||
      reasons.some(r => RATE_LIMIT_REASONS.has(r)) ||
      fullText.includes('rateLimitExceeded') ||
      fullText.includes('userRateLimitExceeded') ||
      fullText.includes('quotaExceeded')
    ) {
      return [PART_CLIENT_TO_PROXY, STATUS_RESOURCE_EXHAUSTED];
    }
    if (httpStatus === 401 || httpStatus === 403) {
      return [PART_CLIENT_TO_PROXY, STATUS_AUTH_ERROR];
    }
  }

  // 4. Config / user errors.
  for (const e of chain) {
    if (typeof e.code === 'string' && USER_ERROR_CODES.has(e.code)) {
      return [PART_CLIENT_TO_PROXY, STATUS_USER_ERROR];
    }
  }

  // 5. DNS lookup errors.
  for (const e of chain) {
    if (typeof e.code === 'string' && DNS_ERROR_CODES.has(e.code)) {
      return [PART_CLIENT_TO_PROXY, STATUS_DNS_LOOKUP_ERROR];
    }
  }

  // 6. Refresh errors.
  if (isRefresh) {
    return [PART_CLIENT_TO_PROXY, STATUS_REFRESH_FAILED_ERROR];
  }
  for (const e of chain) {
    if (typeof e.code === 'string' && REFRESH_ERROR_CODES.has(e.code)) {
      return [PART_CLIENT_TO_PROXY, STATUS_REFRESH_FAILED_ERROR];
    }
  }

  return [UNKNOWN_VALUE, STATUS_UNKNOWN_ERROR];
}

function isCanceledExport(err: unknown): boolean {
  const code = extractGrpcCode(err);
  if (code === grpc.status.CANCELLED) {
    return true;
  }
  return err instanceof Error && err.name === 'AbortError';
}

function isWriteTooFrequentError(err: unknown): boolean {
  return errorMessageText(err).includes(
    'written more frequently than the maximum sampling period'
  );
}

function isPermanentExportError(err: unknown): boolean {
  const code = extractGrpcCode(err);
  return (
    code === grpc.status.PERMISSION_DENIED ||
    code === grpc.status.UNAUTHENTICATED ||
    code === grpc.status.NOT_FOUND ||
    code === grpc.status.FAILED_PRECONDITION
  );
}

interface GrpcErrorInfo {
  reason?: string;
  metadata?: Record<string, unknown>;
}

function extractGrpcErrorInfo(err: unknown): GrpcErrorInfo | undefined {
  for (const e of collectErrorChain(err)) {
    if (Array.isArray(e.statusDetails)) {
      for (const detail of e.statusDetails) {
        if (!detail || typeof detail !== 'object') {
          continue;
        }
        const d = detail as {
          reason?: unknown;
          metadata?: Record<string, unknown>;
        };
        if (typeof d.reason === 'string' || d.metadata) {
          return {
            reason: typeof d.reason === 'string' ? d.reason : undefined,
            metadata:
              d.metadata && typeof d.metadata === 'object'
                ? d.metadata
                : undefined,
          };
        }
      }
    }
    if (typeof e.reason === 'string' || e.errorInfoMetadata) {
      return {
        reason: typeof e.reason === 'string' ? e.reason : undefined,
        metadata:
          e.errorInfoMetadata && typeof e.errorInfoMetadata === 'object'
            ? e.errorInfoMetadata
            : undefined,
      };
    }
  }
  return undefined;
}

function extractBilledProject(err: unknown, fallbackProjectId: string): string {
  const meta = extractGrpcErrorInfo(err)?.metadata;
  if (meta) {
    const containerInfo = meta['containerInfo'];
    if (typeof containerInfo === 'string' && containerInfo.trim()) {
      return containerInfo.trim().replace(/^projects\//, '');
    }
    const consumer = meta['consumer'];
    if (typeof consumer === 'string' && consumer.trim()) {
      return consumer.trim().replace(/^projects\//, '');
    }
  }
  return fallbackProjectId;
}

function isInsufficientScopeError(err: unknown): boolean {
  const code = extractGrpcCode(err);
  if (code !== grpc.status.PERMISSION_DENIED) {
    return false;
  }
  if (extractGrpcErrorInfo(err)?.reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT') {
    return true;
  }
  const msg = errorMessageText(err);
  return (
    msg.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT') ||
    msg.toLowerCase().includes('insufficient authentication scopes')
  );
}

function isServiceDisabledError(err: unknown): boolean {
  if (extractGrpcErrorInfo(err)?.reason === 'SERVICE_DISABLED') {
    return true;
  }
  const msg = errorMessageText(err);
  return (
    msg.includes('SERVICE_DISABLED') ||
    msg.includes('Cloud Monitoring API has not been used')
  );
}

function isUniverseDomainError(err: unknown): boolean {
  return errorMessageText(err).toLowerCase().includes('universe domain');
}

export function formatRemediationHint(
  err: unknown,
  projectId: string,
  principal: string
): string {
  const who = principal
    ? `principal ${principal}`
    : 'the identity used by the connector';
  let hint: string;
  if (isInsufficientScopeError(err)) {
    hint = `To fix, include the ${MONITORING_WRITE_SCOPE} (or cloud-platform) scope in the auth client passed to the connector, for ${who}.`;
  } else if (isServiceDisabledError(err)) {
    const billedProject = extractBilledProject(err, projectId);
    hint = `To fix, enable the Cloud Monitoring API (monitoring.googleapis.com) on project ${billedProject}.`;
  } else if (isUniverseDomainError(err)) {
    hint =
      'To fix, make sure the credentials passed to the connector belong to the same universe domain as the Connector (see universeDomain).';
  } else {
    hint = `To fix, grant roles/monitoring.metricWriter on project ${projectId} to ${who}.`;
  }
  return `${hint} To turn built-in metrics off, pass enableBuiltInMetrics: false to new Connector().`;
}

function singleLine(err: unknown): string {
  return errorMessageText(err).replace(/\s+/g, ' ').trim();
}

function nextBackoff(prev: number, initial: number, max: number): number {
  if (prev <= 0) {
    return Math.min(initial, max);
  }
  return Math.min(2 * prev, max);
}

function jitter(ms: number): number {
  const factor = 1 + telemetryConfig.backoffJitter * (2 * Math.random() - 1);
  return Math.max(0, Math.floor(ms * factor));
}

function hrTimeToTimestamp(
  hrTime: [number, number]
): protos.google.protobuf.ITimestamp {
  return {
    seconds: hrTime[0],
    nanos: hrTime[1],
  };
}

function cumulativeInterval(
  startTime: [number, number],
  endTime: [number, number]
): protos.google.monitoring.v3.ITimeInterval {
  const startMs = startTime[0] * 1000 + Math.floor(startTime[1] / 1_000_000);
  const endMs = endTime[0] * 1000 + Math.floor(endTime[1] / 1_000_000);
  if (endMs <= startMs) {
    let adjSec = startTime[0];
    let adjNanos = startTime[1] + 1_000_000;
    if (adjNanos >= 1_000_000_000) {
      adjSec += 1;
      adjNanos -= 1_000_000_000;
    }
    return {
      startTime: hrTimeToTimestamp(startTime),
      endTime: {seconds: adjSec, nanos: adjNanos},
    };
  }
  return {
    startTime: hrTimeToTimestamp(startTime),
    endTime: hrTimeToTimestamp(endTime),
  };
}

export class ServiceTimeSeriesExporter implements PushMetricExporter {
  private readonly projectId: string;
  private readonly projectName: string;
  private readonly client: MonitoringClientLike;
  private readonly principal: string;
  private exportedOnce = false;
  private lastErr = '';
  private backoffMs = 0;
  private permanent = false;
  private suspendedUntil = 0;

  constructor(projectId: string, client: MonitoringClientLike, principal = '') {
    this.projectId = projectId;
    this.projectName = `projects/${projectId}`;
    this.client = client;
    this.principal = principal;
  }

  export(
    metrics: ResourceMetrics,
    resultCallback: (result: {code: number}) => void
  ): void {
    this.exportAsync(metrics, telemetryConfig.exportTimeoutMs)
      .then(() => resultCallback({code: 0}))
      .catch(() => resultCallback({code: 0}));
  }

  async exportAsync(
    metrics: ResourceMetrics,
    timeoutMs: number
  ): Promise<void> {
    if (Date.now() < this.suspendedUntil) {
      return;
    }
    const series = this.toTimeSeries(metrics);
    if (series.length === 0) {
      return;
    }
    const deadline = Date.now() + Math.max(0, timeoutMs);
    try {
      for (let i = 0; i < series.length; i += telemetryConfig.maxBatchWrite) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `Timed out writing built-in metrics after ${i} of ${series.length} time series`
          );
        }
        await this.client.createServiceTimeSeries(
          {
            name: this.projectName,
            timeSeries: series.slice(i, i + telemetryConfig.maxBatchWrite),
          },
          {timeout: remaining}
        );
      }
      this.handleSuccess();
    } catch (err) {
      this.handleError(err, deadline);
    }
  }

  private handleSuccess(): void {
    if (!this.exportedOnce) {
      telemetryConfig.debugFn(
        `[${this.projectId}] built-in metrics: first export succeeded`
      );
      this.exportedOnce = true;
    }
    if (this.lastErr) {
      telemetryConfig.debugFn(
        `[${this.projectId}] built-in metrics export recovered`
      );
      this.lastErr = '';
    }
    this.backoffMs = 0;
  }

  handleError(err: unknown, deadline: number): void {
    if (isCanceledExport(err)) {
      return;
    }
    if (isWriteTooFrequentError(err)) {
      telemetryConfig.debugFn(
        `[${this.projectId}] built-in metrics final flush dropped by Monitoring API (30s minimum write interval): ${singleLine(
          err
        )}`
      );
      return;
    }

    const timedOut =
      Date.now() >= deadline ||
      extractGrpcCode(err) === grpc.status.DEADLINE_EXCEEDED;
    const permanent = !timedOut && isPermanentExportError(err);
    const initial = permanent
      ? telemetryConfig.permanentInitialBackoffMs
      : telemetryConfig.transientInitialBackoffMs;
    const maxBackoff = permanent
      ? telemetryConfig.permanentMaxBackoffMs
      : telemetryConfig.transientMaxBackoffMs;

    if (this.permanent !== permanent) {
      this.backoffMs = 0;
      this.permanent = permanent;
    }
    this.backoffMs = nextBackoff(this.backoffMs, initial, maxBackoff);
    this.suspendedUntil = Date.now() + jitter(this.backoffMs);

    const hint = formatRemediationHint(err, this.projectId, this.principal);
    if (permanent && !permanentErrorWarned) {
      permanentErrorWarned = true;
      telemetryConfig.warnFn(
        `@google-cloud/cloud-sql-connector: built-in metrics export failed for project ${
          this.projectId
        }: ${singleLine(err)}. ${hint} Retries back off exponentially up to ${Math.round(
          telemetryConfig.permanentMaxBackoffMs / 1000
        )}s; further failures are reported via debug logging only.`
      );
    }

    const msg = errorMessageText(err);
    if (msg !== this.lastErr) {
      this.lastErr = msg;
      if (permanent) {
        telemetryConfig.debugFn(
          `[${this.projectId}] built-in metrics export failed, suspending export (backoff ${this.backoffMs}ms, max ${maxBackoff}ms): ${msg}. ${hint}`
        );
      } else {
        telemetryConfig.debugFn(
          `[${this.projectId}] built-in metrics export failed, retrying with backoff (${this.backoffMs}ms, max ${maxBackoff}ms): ${msg}`
        );
      }
    }
  }

  getBackoffMsForTests(): number {
    return this.backoffMs;
  }

  private toTimeSeries(
    metrics: ResourceMetrics
  ): protos.google.monitoring.v3.ITimeSeries[] {
    const result: protos.google.monitoring.v3.ITimeSeries[] = [];
    for (const scopeMetrics of metrics.scopeMetrics) {
      for (const metricData of scopeMetrics.metrics) {
        const metricType = `${METRIC_PREFIX}/${metricData.descriptor.name}`;
        if (!EXPORTED_METRIC_TYPES.has(metricType)) {
          continue;
        }
        const unit = metricData.descriptor.unit || '';
        if (metricData.dataPointType === DataPointType.SUM) {
          const isCumulative = metricData.isMonotonic;
          const metricKind = isCumulative
            ? METRIC_KIND_CUMULATIVE
            : METRIC_KIND_GAUGE;
          for (const dp of metricData.dataPoints) {
            const {metricLabels, resourceLabels} = splitLabels(dp.attributes);
            const interval: protos.google.monitoring.v3.ITimeInterval =
              isCumulative
                ? cumulativeInterval(dp.startTime, dp.endTime)
                : {endTime: hrTimeToTimestamp(dp.endTime)};
            const value: protos.google.monitoring.v3.ITypedValue =
              metricData.descriptor.valueType === ValueType.INT
                ? {int64Value: Math.trunc(dp.value)}
                : {doubleValue: dp.value};
            result.push({
              metric: {type: metricType, labels: metricLabels},
              resource: {type: MONITORED_RESOURCE, labels: resourceLabels},
              metricKind,
              unit,
              points: [{interval, value}],
            });
          }
        } else if (metricData.dataPointType === DataPointType.HISTOGRAM) {
          const metricKind = METRIC_KIND_CUMULATIVE;
          for (const dp of metricData.dataPoints) {
            const {metricLabels, resourceLabels} = splitLabels(dp.attributes);
            const count = dp.value.count;
            const sum = dp.value.sum ?? 0;
            const mean = count > 0 ? sum / count : 0;
            const interval: protos.google.monitoring.v3.ITimeInterval =
              cumulativeInterval(dp.startTime, dp.endTime);
            result.push({
              metric: {type: metricType, labels: metricLabels},
              resource: {type: MONITORED_RESOURCE, labels: resourceLabels},
              metricKind,
              unit,
              points: [
                {
                  interval,
                  value: {
                    distributionValue: {
                      count,
                      mean,
                      bucketCounts: dp.value.buckets.counts,
                      bucketOptions: {
                        explicitBuckets: {
                          bounds: dp.value.buckets.boundaries,
                        },
                      },
                    },
                  },
                },
              ],
            });
          }
        }
      }
    }
    return result;
  }

  selectAggregationTemporality(): AggregationTemporality {
    return AggregationTemporality.CUMULATIVE;
  }

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {
    // Shared Monitoring client is closed by TelemetryManager.
  }
}

function splitLabels(attributes: Record<string, unknown>): {
  metricLabels: Record<string, string>;
  resourceLabels: Record<string, string>;
} {
  const metricLabels: Record<string, string> = {};
  const resourceLabels: Record<string, string> = {};
  for (const [k, v] of Object.entries(attributes)) {
    const strVal = v === undefined || v === null ? '' : String(v);
    if (RESOURCE_LABEL_KEYS.has(k)) {
      resourceLabels[k] = strVal;
    } else {
      metricLabels[k] = strVal;
    }
  }
  return {metricLabels, resourceLabels};
}

async function awaitWithTimeout(
  promise: Promise<unknown>,
  timeoutMs: number
): Promise<void> {
  if (timeoutMs <= 0) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

class UnrefPeriodicMetricReader extends MetricReader {
  private readonly exporter: ServiceTimeSeriesExporter;
  private timer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;
  private shutDown = false;

  constructor(exporter: ServiceTimeSeriesExporter, intervalMs: number) {
    super();
    this.exporter = exporter;
    this.timer = setInterval(() => {
      if (!this.inFlight && !this.shutDown) {
        void this.runExport(telemetryConfig.exportTimeoutMs);
      }
    }, intervalMs);
    this.timer.unref();
  }

  private runExport(timeoutMs: number): Promise<void> {
    const p = this.performExport(timeoutMs).finally(() => {
      if (this.inFlight === p) {
        this.inFlight = undefined;
      }
    });
    this.inFlight = p;
    return p;
  }

  private async performExport(timeoutMs: number): Promise<void> {
    try {
      const {resourceMetrics} = await this.collect();
      await this.exporter.exportAsync(resourceMetrics, timeoutMs);
    } catch (err) {
      telemetryConfig.debugFn(
        `Built-in metrics collection failed: ${singleLine(err)}`
      );
    }
  }

  private async drainAndExport(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    if (this.inFlight) {
      await awaitWithTimeout(this.inFlight, deadline - Date.now());
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return;
    }
    await this.runExport(remaining);
  }

  protected async onForceFlush(): Promise<void> {
    await this.drainAndExport(telemetryConfig.exportTimeoutMs);
  }

  protected async onShutdown(): Promise<void> {
    if (this.shutDown) {
      return;
    }
    this.shutDown = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.drainAndExport(telemetryConfig.shutdownTimeoutMs);
  }
}

export interface MetricRecorder {
  recordOpenConnection(attrs: MetricAttributes): void;
  recordClosedConnection(attrs: MetricAttributes): void;
  recordClosedConnectionCount(attrs: MetricAttributes): void;
  recordConnectLatencies(attrs: MetricAttributes, latencyMs: number): void;
  recordConnectionDuration(attrs: MetricAttributes, durationSec: number): void;
  recordOpenConnectionCount(attrs: MetricAttributes): void;
}

export class NullMetricRecorder implements MetricRecorder {
  recordOpenConnection(): void {}
  recordClosedConnection(): void {}
  recordClosedConnectionCount(): void {}
  recordConnectLatencies(): void {}
  recordConnectionDuration(): void {}
  recordOpenConnectionCount(): void {}
}

interface Instruments {
  openConnectionCount: Counter;
  connectLatencies: Histogram;
  openConnections: UpDownCounter;
  closedConnectionCount: Counter;
  connectionDurations: Histogram;
}

class InstanceMetricRecorder implements MetricRecorder {
  private readonly instruments: Instruments;
  private readonly resourceLabels: Readonly<Record<string, string>>;
  private errorLogged = false;

  constructor(
    instruments: Instruments,
    projectId: string,
    region: string,
    instanceId: string,
    clientUid: string,
    applicationName: string,
    clientRegion: string,
    computePlatform: string,
    connectorVersion: string,
    databaseEngineType: string
  ) {
    this.instruments = instruments;
    this.resourceLabels = Object.freeze({
      [RESOURCE_CONTAINER]: projectId,
      [RESOURCE_ID]: `${projectId}:${instanceId}`,
      [CLIENT_UID]: clientUid,
      [APPLICATION_NAME]: applicationName,
      [REGION]: region,
      [CLIENT_REGION]: clientRegion,
      [COMPUTE_PLATFORM]: computePlatform,
      [CONNECTOR_TYPE]: 'nodejs',
      [CONNECTOR_VERSION_KEY]: connectorVersion,
      [DATABASE_ENGINE_TYPE]: databaseEngineType || UNKNOWN_VALUE,
    });
  }

  private safeRecord(op: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      if (!this.errorLogged) {
        this.errorLogged = true;
        telemetryConfig.debugFn(
          `Built-in metrics error in ${op}: ${singleLine(err)}`
        );
      }
    }
  }

  recordOpenConnection(attrs: MetricAttributes): void {
    this.safeRecord('recordOpenConnection', () => {
      this.instruments.openConnections.add(1, {
        [INSTANCE_AUTH_TYPE]: authTypeValue(attrs.authType),
        [INSTANCE_IP_TYPE]: ipTypeValue(attrs.ipType),
        ...this.resourceLabels,
      });
    });
  }

  recordClosedConnection(attrs: MetricAttributes): void {
    this.safeRecord('recordClosedConnection', () => {
      this.instruments.openConnections.add(-1, {
        [INSTANCE_AUTH_TYPE]: authTypeValue(attrs.authType),
        [INSTANCE_IP_TYPE]: ipTypeValue(attrs.ipType),
        ...this.resourceLabels,
      });
    });
  }

  recordClosedConnectionCount(attrs: MetricAttributes): void {
    this.safeRecord('recordClosedConnectionCount', () => {
      this.instruments.closedConnectionCount.add(1, {
        [INSTANCE_AUTH_TYPE]: authTypeValue(attrs.authType),
        [INSTANCE_IP_TYPE]: ipTypeValue(attrs.ipType),
        [STATUS]: attrs.dialStatus || CONNECT_SUCCESS,
        ...this.resourceLabels,
      });
    });
  }

  recordConnectLatencies(attrs: MetricAttributes, latencyMs: number): void {
    this.safeRecord('recordConnectLatencies', () => {
      this.instruments.connectLatencies.record(Math.max(0, latencyMs), {
        [INSTANCE_AUTH_TYPE]: authTypeValue(attrs.authType),
        [INSTANCE_IP_TYPE]: ipTypeValue(attrs.ipType),
        ...this.resourceLabels,
      });
    });
  }

  recordConnectionDuration(attrs: MetricAttributes, durationSec: number): void {
    this.safeRecord('recordConnectionDuration', () => {
      this.instruments.connectionDurations.record(Math.max(0, durationSec), {
        [INSTANCE_AUTH_TYPE]: authTypeValue(attrs.authType),
        [INSTANCE_IP_TYPE]: ipTypeValue(attrs.ipType),
        ...this.resourceLabels,
      });
    });
  }

  recordOpenConnectionCount(attrs: MetricAttributes): void {
    this.safeRecord('recordOpenConnectionCount', () => {
      this.instruments.openConnectionCount.add(1, {
        [INSTANCE_AUTH_TYPE]: authTypeValue(attrs.authType),
        [INSTANCE_IP_TYPE]: ipTypeValue(attrs.ipType),
        [CONNECTION_PART]: attrs.connectionPart ?? '',
        [STATUS]: attrs.attemptStatus || CONNECT_SUCCESS,
        ...this.resourceLabels,
      });
    });
  }
}

export class TelemetryProvider {
  private readonly provider: MeterProvider;
  private readonly instruments: Instruments;
  private readonly clientUid: string;
  private readonly applicationName: string;
  private readonly clientRegion: string;
  private readonly computePlatform: string;
  private readonly connectorVersion: string;
  private shutDown = false;

  constructor(opts: {
    projectId: string;
    clientUid: string;
    applicationName: string;
    clientRegion: string;
    computePlatform: string;
    connectorVersion: string;
    monitoringClient: MonitoringClientLike;
    principal?: string;
    exportIntervalMs?: number;
  }) {
    this.clientUid = opts.clientUid;
    this.applicationName = opts.applicationName;
    this.clientRegion = opts.clientRegion;
    this.computePlatform = opts.computePlatform;
    this.connectorVersion = opts.connectorVersion;

    const exporter = new ServiceTimeSeriesExporter(
      opts.projectId,
      opts.monitoringClient,
      opts.principal
    );
    const reader = new UnrefPeriodicMetricReader(
      exporter,
      opts.exportIntervalMs ?? telemetryConfig.exportIntervalMs
    );

    // Explicitly construct an isolated resource so OTEL_SERVICE_NAME and
    // OTEL_RESOURCE_ATTRIBUTES never leak onto Cloud Monitoring metrics.
    const resource = resourceFromAttributes({
      [RESOURCE_TYPE_KEY]: MONITORED_RESOURCE,
    });

    this.provider = new MeterProvider({
      resource,
      readers: [reader],
      views: [
        {
          instrumentName: CONNECT_LATENCIES,
          instrumentType: InstrumentType.HISTOGRAM,
          aggregation: {
            type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
            options: {boundaries: CONNECT_LATENCY_BUCKETS_MS},
          },
        },
        {
          instrumentName: CONNECTION_DURATIONS,
          instrumentType: InstrumentType.HISTOGRAM,
          aggregation: {
            type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
            options: {boundaries: CONNECTION_DURATION_BUCKETS_S},
          },
        },
      ],
    });

    const meter = this.provider.getMeter(METER_NAME, opts.connectorVersion);
    this.instruments = {
      openConnectionCount: meter.createCounter(OPEN_CONNECTION_COUNT, {
        unit: '1',
        valueType: ValueType.INT,
      }),
      connectLatencies: meter.createHistogram(CONNECT_LATENCIES, {
        unit: 'ms',
        valueType: ValueType.DOUBLE,
      }),
      openConnections: meter.createUpDownCounter(OPEN_CONNECTIONS, {
        unit: '1',
        valueType: ValueType.INT,
      }),
      closedConnectionCount: meter.createCounter(CLOSED_CONNECTION_COUNT, {
        unit: '1',
        valueType: ValueType.INT,
      }),
      connectionDurations: meter.createHistogram(CONNECTION_DURATIONS, {
        unit: 's',
        valueType: ValueType.DOUBLE,
      }),
    };
  }

  createRecorder(
    projectId: string,
    region: string,
    instanceId: string,
    databaseEngineType = UNKNOWN_VALUE
  ): MetricRecorder {
    return new InstanceMetricRecorder(
      this.instruments,
      projectId,
      region,
      instanceId,
      this.clientUid,
      this.applicationName,
      this.clientRegion,
      this.computePlatform,
      this.connectorVersion,
      databaseEngineType
    );
  }

  async shutdown(): Promise<void> {
    if (this.shutDown) {
      return;
    }
    this.shutDown = true;
    try {
      await this.provider.shutdown();
    } catch (err) {
      telemetryConfig.debugFn(
        `Built-in metrics provider shutdown failed: ${singleLine(err)}`
      );
    }
  }
}

export interface TelemetryManagerOptions {
  enableBuiltInMetrics?: boolean;
  applicationName?: string;
  computePlatform?: ComputePlatform | string;
  universeDomain?: string;
  sqlAdminAPIEndpoint?: string;
  userAgent?: string;
  metricsAuth: GoogleAuth<AuthClient>;
  usedDefaultCredentials: boolean;
}

// Wraps a caller-supplied GoogleAuth so MetricServiceClient's constructor
// writes defaultServicePath, defaultScopes, and useJWTAccessWithScope onto
// this adapter rather than mutating the caller's GoogleAuth or AuthClient.
function createIsolatedMetricsAuth(
  auth: GoogleAuth<AuthClient>
): Record<string, unknown> {
  return {
    defaultServicePath: undefined as string | undefined,
    defaultScopes: undefined as string | string[] | undefined,
    useJWTAccessWithScope: undefined as boolean | undefined,
    getUniverseDomain: () => auth.getUniverseDomain(),
    getProjectId: () => auth.getProjectId(),
    getClient: async () => {
      const client = await auth.getClient();
      const proto = Object.getPrototypeOf(client) as object | null;
      const wrapper = Object.create(proto) as {
        getRequestHeaders: (url?: string) => Promise<Headers>;
      };
      wrapper.getRequestHeaders = (url?: string) =>
        client.getRequestHeaders(url);
      return wrapper;
    },
  };
}

interface CachedRecorder {
  recorder: MetricRecorder;
  engine: string;
  testOverride?: boolean;
}

export class TelemetryManager {
  public readonly enabled: boolean;
  public readonly applicationName: string;
  public readonly configuredComputePlatform?: ComputePlatform;
  private readonly effectiveUniverseDomain: string;
  private readonly userAgent?: string;
  private readonly metricsAuth: GoogleAuth<AuthClient>;
  private readonly usedDefaultCredentials: boolean;
  private readonly providers = new Map<string, TelemetryProvider>();
  private readonly recorders = new Map<string, CachedRecorder>();
  private monitoringClient?: MonitoringClientLike;
  private initPromise?: Promise<void>;
  private shutdownPromise?: Promise<void>;
  private initialized = false;
  private closed = false;
  private clientUid = '';
  private clientRegion = UNKNOWN_VALUE;
  private computePlatform = UNKNOWN_VALUE;
  private principal = '';

  constructor(opts: TelemetryManagerOptions) {
    if (opts.computePlatform !== undefined && opts.computePlatform !== '') {
      this.configuredComputePlatform = parseComputePlatform(
        String(opts.computePlatform)
      );
    }
    this.applicationName = opts.applicationName ?? '';
    this.effectiveUniverseDomain =
      opts.universeDomain ||
      process.env.GOOGLE_CLOUD_UNIVERSE_DOMAIN ||
      DEFAULT_UNIVERSE_DOMAIN;
    this.userAgent = opts.userAgent;
    this.metricsAuth = opts.metricsAuth;
    this.usedDefaultCredentials = opts.usedDefaultCredentials;

    if (opts.enableBuiltInMetrics !== undefined) {
      this.enabled = opts.enableBuiltInMetrics;
    } else if (this.effectiveUniverseDomain !== DEFAULT_UNIVERSE_DOMAIN) {
      telemetryConfig.debugFn(
        `built-in metrics are off by default in universe "${this.effectiveUniverseDomain}"; pass enableBuiltInMetrics: true to enable them`
      );
      this.enabled = false;
    } else if (
      opts.sqlAdminAPIEndpoint &&
      !isDefaultUniverseEndpoint(opts.sqlAdminAPIEndpoint)
    ) {
      telemetryConfig.debugFn(
        `built-in metrics are off by default for custom admin API endpoint "${opts.sqlAdminAPIEndpoint}"; pass enableBuiltInMetrics: true to enable them`
      );
      this.enabled = false;
    } else {
      this.enabled = true;
    }
  }

  async ensureInitialized(): Promise<void> {
    if (!this.enabled || this.closed || this.initialized) {
      return;
    }
    if (!this.initPromise) {
      this.initPromise = this.initialize();
    }
    await this.initPromise;
  }

  private async closeMonitoringClient(
    client: MonitoringClientLike
  ): Promise<void> {
    try {
      await client.close();
    } catch (err) {
      telemetryConfig.debugFn(
        `Monitoring client failed to close cleanly: ${singleLine(err)}`
      );
    }
  }

  private async initialize(): Promise<void> {
    let client: MonitoringClientLike | undefined;
    try {
      if (this.closed) {
        return;
      }
      this.clientUid = randomUUID();
      const clientOpts: Record<string, unknown> = {
        auth: this.usedDefaultCredentials
          ? this.metricsAuth
          : createIsolatedMetricsAuth(this.metricsAuth),
        universeDomain: this.effectiveUniverseDomain,
        libName: 'cloud-sql-nodejs-connector',
        libVersion: CONNECTOR_VERSION,
      };
      if (this.userAgent) {
        clientOpts['grpc.primary_user_agent'] = this.userAgent;
      }
      if (telemetryConfig.monitoringClientFactory) {
        client = telemetryConfig.monitoringClientFactory(clientOpts);
      } else {
        const {MetricServiceClient: MonitoringClient} =
          await import('@google-cloud/monitoring');
        if (this.closed) {
          return;
        }
        client = new MonitoringClient(
          clientOpts as ConstructorParameters<typeof MetricServiceClient>[0]
        ) as unknown as MonitoringClientLike;
      }
      if (typeof client.initialize === 'function') {
        await client.initialize();
      }
      if (this.closed) {
        await this.closeMonitoringClient(client);
        return;
      }

      const zoneText = await queryMetadata(METADATA_ZONE_URL);
      if (this.closed) {
        await this.closeMonitoringClient(client);
        return;
      }
      const onGce = zoneText !== undefined;
      this.clientRegion = parseClientRegionFromZone(zoneText);
      this.computePlatform =
        this.configuredComputePlatform ?? detectComputePlatformFromEnv(onGce);
      this.principal = await detectPrincipal(
        this.usedDefaultCredentials,
        onGce
      );
      if (this.closed) {
        await this.closeMonitoringClient(client);
        return;
      }

      this.monitoringClient = client;
      this.initialized = true;
    } catch (err) {
      telemetryConfig.debugFn(
        `Built-in metrics exporter failed to initialize: ${singleLine(err)}`
      );
      if (client) {
        await this.closeMonitoringClient(client);
      }
      this.monitoringClient = undefined;
      this.initialized = true;
    }
  }

  getRecorder(
    projectId: string,
    region: string,
    instanceId: string,
    databaseEngineType = UNKNOWN_VALUE
  ): MetricRecorder {
    if (!this.enabled || this.closed || !this.monitoringClient) {
      return new NullMetricRecorder();
    }
    const key = `${projectId}:${region}:${instanceId}`;
    const normalizedEngine =
      databaseEngineType && databaseEngineType !== UNKNOWN_VALUE
        ? databaseEngineType
        : UNKNOWN_VALUE;
    const existing = this.recorders.get(key);
    if (existing) {
      if (
        existing.testOverride ||
        normalizedEngine === UNKNOWN_VALUE ||
        existing.engine === normalizedEngine
      ) {
        return existing.recorder;
      }
    }
    let provider = this.providers.get(projectId);
    if (!provider) {
      provider = new TelemetryProvider({
        projectId,
        clientUid: this.clientUid,
        applicationName: this.applicationName,
        clientRegion: this.clientRegion,
        computePlatform: this.computePlatform,
        connectorVersion: CONNECTOR_VERSION,
        monitoringClient: this.monitoringClient,
        principal: this.principal,
      });
      this.providers.set(projectId, provider);
    }
    const recorder = provider.createRecorder(
      projectId,
      region,
      instanceId,
      normalizedEngine
    );
    this.recorders.set(key, {recorder, engine: normalizedEngine});
    return recorder;
  }

  setRecorderForTests(key: string, recorder: MetricRecorder): void {
    this.initialized = true;
    if (!this.monitoringClient) {
      this.monitoringClient = {
        async createServiceTimeSeries() {},
        async close() {},
      };
    }
    this.recorders.set(key, {
      recorder,
      engine: UNKNOWN_VALUE,
      testOverride: true,
    });
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.closed = true;
    this.shutdownPromise = this.doShutdown();
    return this.shutdownPromise;
  }

  private async doShutdown(): Promise<void> {
    const deadline = Date.now() + telemetryConfig.shutdownTimeoutMs;
    const providers = Array.from(this.providers.values());
    this.providers.clear();
    this.recorders.clear();

    if (providers.length > 0) {
      await awaitWithTimeout(
        Promise.allSettled(providers.map(p => p.shutdown())),
        deadline - Date.now()
      );
    }

    if (this.initPromise) {
      await awaitWithTimeout(this.initPromise, deadline - Date.now());
    }

    if (this.monitoringClient) {
      const client = this.monitoringClient;
      this.monitoringClient = undefined;
      await this.closeMonitoringClient(client);
    }
  }
}
