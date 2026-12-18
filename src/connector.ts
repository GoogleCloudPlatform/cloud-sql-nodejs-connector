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

import {createServer, Server, Socket} from 'node:net';

import {promisify} from 'node:util';
import {AuthClient, GoogleAuth} from 'google-auth-library';
import {CloudSQLInstance} from './cloud-sql-instance';
import {
  formatCnFallbackWarning,
  getSocket,
  isAuthorizedDomainName,
  normalizeDnsName,
} from './socket';
import {IpAddressTypes} from './ip-addresses';
import {AuthTypes} from './auth-types';
import {SQLAdminFetcher} from './sqladmin-fetcher';
import {CloudSQLConnectorError} from './errors';
import {resolveInstanceName} from './parse-instance-connection-name';
import {SqlDataClient} from './sql-data-client';
import {InstanceConnectionInfo} from './instance-connection-info';
import {
  classifyDialError,
  ComputePlatform,
  CONNECT_ERROR,
  CONNECT_SUCCESS,
  detectDatabaseEngineType,
  MetricAttributes,
  MetricRecorder,
  NullMetricRecorder,
  TelemetryManager,
} from './telemetry';

// These Socket types are subsets from nodejs definitely typed repo, ref:
// https://github.com/DefinitelyTyped/DefinitelyTyped/blob/ae0fe42ff0e6e820e8ae324acf4f8e944aa1b2b7/types/node/v18/net.d.ts#L437
export declare interface UnixSocketOptions {
  path: string | undefined;
  readableAll?: boolean | undefined;
  writableAll?: boolean | undefined;
}

export function cooldownBackoff(base: number, attempt: number): number {
  const multi = 1.618;
  const exp = attempt - 1 + Math.random();
  return Math.floor(base * Math.pow(multi, exp));
}

// Connector.getOptions accepts a ConnectionOptions object to configure how
// the connector will connect to the Cloud SQL instance.
//
// const connector = new Connector()
// const connectionOptions:ConnectionOptions = {
//   ipType: 'PUBLIC',
//   instanceConnectionName: 'PROJECT:REGION:INSTANCE',
// };
export declare interface ConnectionOptions {
  authType?: AuthTypes;
  ipType?: IpAddressTypes;
  instanceConnectionName?: string;
  domainName?: string;
  failoverPeriod?: number;
  limitRateInterval?: number;
  sqlDataEndpoint?: string;
  sqlDataStreamTimeout?: number;
  sqlDataKeepAliveTimeMs?: number;
  sqlDataKeepAliveTimeoutMs?: number;
  resourceExhaustedCooldownPeriod?: number;
}

export declare interface SocketConnectionOptions extends ConnectionOptions {
  listenOptions: UnixSocketOptions;
}

interface StreamFunction {
  (): Socket;
}

interface PromisedStreamFunction {
  (): Promise<Socket>;
}

// DriverOptions is the interface describing the object returned by
// the Connector.getOptions method, e.g:
// const connector = new Connector()
// const driverOptions:DriverOptions = await connector.getOptions({
//   ipType: 'PUBLIC',
//   instanceConnectionName: 'PROJECT:REGION:INSTANCE',
// });
export declare interface DriverOptions {
  stream: StreamFunction;
}

export declare interface TediousDriverOptions {
  connector: PromisedStreamFunction;
  encrypt: boolean;
}
// CacheEntry holds the in-flight promise, resolved instance metadata, or
// terminal error for a cached Cloud SQL instance entry.
class CacheEntry {
  promise: Promise<CloudSQLInstance>;
  instance?: CloudSQLInstance;
  err?: Error;
  private settled = false;

  constructor(promise: Promise<CloudSQLInstance>) {
    this.promise = promise;
    this.promise.then(
      inst => {
        this.instance = inst;
        this.settled = true;
      },
      err => {
        this.err = err;
        this.settled = true;
      }
    );
  }

  isResolved(): boolean {
    return Boolean(this.instance);
  }
  isError(): boolean {
    return Boolean(this.err);
  }
  isPending(): boolean {
    return !this.settled;
  }
}

// Internal mapping of the CloudSQLInstances that
// adds extra logic to async initialize items.
class CloudSQLInstanceMap extends Map<string, CacheEntry> {
  private readonly sqlAdminFetcher: SQLAdminFetcher;
  private closed = false;

  constructor(sqlAdminFetcher: SQLAdminFetcher) {
    super();
    this.sqlAdminFetcher = sqlAdminFetcher;
  }

  // Marks the map closed so background failover callbacks stop spawning entries.
  close(): void {
    this.closed = true;
  }

  isClosed(): boolean {
    return this.closed;
  }

  private cacheKey(opts: ConnectionOptions): string {
    //TODO: for now, the cache key function must be synchronous.
    //  When we implement the async connection info from
    //  https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/pull/426
    //  then the cache key should contain both the domain name
    //  and the resolved instance name.
    return (
      (opts.instanceConnectionName || opts.domainName) +
      '-' +
      opts.authType +
      '-' +
      opts.ipType
    );
  }

  // Starts loading a new CloudSQLInstance for key and stores its CacheEntry.
  private startLoad(
    key: string,
    opts: ConnectionOptions
  ): Promise<CloudSQLInstance> {
    const promise = CloudSQLInstance.getCloudSQLInstance({
      instanceConnectionName: opts.instanceConnectionName,
      domainName: opts.domainName,
      authType: opts.authType || AuthTypes.PASSWORD,
      ipType: opts.ipType || IpAddressTypes.PUBLIC,
      limitRateInterval: opts.limitRateInterval || 30 * 1000, // 30 sec
      sqlAdminFetcher: this.sqlAdminFetcher,
      failoverPeriod: opts.failoverPeriod,
      onDomainChanged: () => {
        if (!this.closed && this.get(key) === newEntry) {
          // Proactively replace the closed entry so existing connection pools
          // reusing the stream() closure seamlessly dial the new primary.
          this.startLoad(key, opts);
        }
      },
    });
    const newEntry = new CacheEntry(promise);
    this.set(key, newEntry);
    promise.then(
      inst => {
        if (this.closed && inst) {
          inst.close();
        }
      },
      () => {
        // Error is captured on CacheEntry and surfaced to callers awaiting promise.
      }
    );
    return promise;
  }

  // Starts a background reload if the connector is open and no load is pending.
  // Note: reloads on persistent errors are driven by caller connection attempts
  // (no background retry loop), matching the Go connector's remove-on-error pattern.
  reloadInstance(opts: ConnectionOptions): void {
    if (this.closed) {
      return;
    }
    const key = this.cacheKey(opts);
    if (this.get(key)?.isPending()) {
      return;
    }
    this.startLoad(key, opts);
  }

  getEntry(opts: ConnectionOptions): CacheEntry | undefined {
    return this.get(this.cacheKey(opts));
  }

  async loadInstance(opts: ConnectionOptions): Promise<void> {
    if (this.closed) {
      throw new CloudSQLConnectorError({
        code: 'ERRCLOSED',
        message: 'The connector was closed.',
      });
    }
    // in case an instance to that connection name has already
    // been setup there's no need to set it up again
    const key = this.cacheKey(opts);
    const entry = this.get(key);
    if (entry) {
      if (entry.isResolved()) {
        await entry.instance?.checkDomainChanged();
        const current = this.get(key);
        if (current?.isResolved() && !current.instance?.isClosed?.()) {
          return;
        }
        if (current?.isPending()) {
          await current.promise;
          return;
        }
      } else if (entry.isError()) {
        // The instance failed its initial refresh. Remove it from the
        // cache and throw the error.
        this.delete(key);
        throw entry.err;
      } else if (entry.isPending()) {
        // The instance initial refresh is in progress.
        await entry.promise;
        return;
      }
    }

    // Start the refresh and add a cache entry.
    await this.startLoad(key, opts);
  }

  getInstance(opts: ConnectionOptions): CloudSQLInstance {
    const connectionInstance = this.get(this.cacheKey(opts));
    if (!connectionInstance || !connectionInstance.instance) {
      throw new CloudSQLConnectorError({
        message: `Cannot find info for instance: ${
          opts.instanceConnectionName || opts.domainName
        }`,
        code: 'ENOINSTANCEINFO',
      });
    }
    return connectionInstance.instance;
  }
}

// Returns a Socket that destroys itself with err on the next check phase
// (after both synchronous listeners and async Promise microtask listeners
// such as tedious and SqlDataClient attach).
function createFailingSocket(err: Error): Socket {
  const socket = new Socket();
  socket.connect = () => socket;
  socket.on('error', () => {});
  setImmediate(() => {
    socket.destroy(err);
  });
  return socket;
}

export interface SqlDataState {
  allowed: boolean;
  cooldownUntil: number;
  lastErr?: Error;
  backoffCounter: number;
}

export interface ConnectorOptions {
  auth?: GoogleAuth<AuthClient> | AuthClient;
  sqlAdminAPIEndpoint?: string;
  /**
   * The Trusted Partner Cloud (TPC) Domain DNS of the service used to make requests.
   * Defaults to the `GOOGLE_CLOUD_UNIVERSE_DOMAIN` environment variable, or
   * `googleapis.com` if it is not set.
   */
  universeDomain?: string;
  userAgent?: string;
  sqlDataEndpoint?: string;
  sqlDataStreamTimeout?: number;
  sqlDataKeepAliveTimeMs?: number;
  sqlDataKeepAliveTimeoutMs?: number;
  resourceExhaustedCooldownPeriod?: number;
  /**
   * Controls built-in client-side Cloud Monitoring metrics exported under
   * `cloudsql.googleapis.com/client/connector/`. Defaults to `true` in the
   * default `googleapis.com` universe with standard endpoints, and `false` in
   * custom universes or when a custom non-default endpoint is configured.
   */
  enableBuiltInMetrics?: boolean;
  /**
   * Optional application identifier attached as the `application_name` label
   * on the `cloudsql.googleapis.com/InstanceClient` monitored resource.
   */
  applicationName?: string;
  /**
   * Optional override for the `compute_platform` label on the
   * `cloudsql.googleapis.com/InstanceClient` monitored resource. Must be a
   * valid {@link ComputePlatform} value (case-insensitive); auto-detected from
   * the runtime environment when omitted.
   */
  computePlatform?: ComputePlatform | string;
}

const SQL_DATA_DOMAIN_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedAuthoritativeDnsNames {
  dnsNames: string[];
  dnsName: string;
  databaseVersion?: string;
  expiry: number;
}

// The Connector class is the main public API to interact
// with the Cloud SQL Node.js Connector.
export class Connector {
  private readonly instances: CloudSQLInstanceMap;
  private readonly sqlAdminFetcher: SQLAdminFetcher;
  private readonly localProxies: Set<Server>;
  private readonly sockets: Set<Socket>;
  private readonly openCloseHooks = new Set<() => void>();
  private readonly sqlDataEndpoint?: string;
  private readonly universeDomain?: string;
  private readonly sqlDataStreamTimeout?: number;
  private readonly sqlDataKeepAliveTimeMs?: number;
  private readonly sqlDataKeepAliveTimeoutMs?: number;
  private readonly resourceExhaustedCooldownPeriod: number;
  private readonly sqlDataTunnels = new Map<string, SqlDataClient>();
  private readonly sqlDataStates = new Map<string, SqlDataState>();
  private readonly sqlDataFallbackIpTypes = new Map<string, IpAddressTypes>();
  private readonly sqlDataDnsNamesCache = new Map<
    string,
    CachedAuthoritativeDnsNames
  >();
  private readonly warnedCnFallbackKeys = new Set<string>();
  private readonly telemetry: TelemetryManager;
  private closePromise?: Promise<void>;

  constructor(opts: ConnectorOptions = {}) {
    this.sqlAdminFetcher = new SQLAdminFetcher({
      loginAuth: opts.auth,
      sqlAdminAPIEndpoint: opts.sqlAdminAPIEndpoint,
      universeDomain: opts.universeDomain,
      userAgent: opts.userAgent,
    });
    this.instances = new CloudSQLInstanceMap(this.sqlAdminFetcher);
    this.localProxies = new Set();
    this.sockets = new Set();
    this.sqlDataEndpoint = opts.sqlDataEndpoint;
    this.universeDomain = opts.universeDomain;
    this.sqlDataStreamTimeout = opts.sqlDataStreamTimeout;
    this.sqlDataKeepAliveTimeMs = opts.sqlDataKeepAliveTimeMs;
    this.sqlDataKeepAliveTimeoutMs = opts.sqlDataKeepAliveTimeoutMs;
    this.resourceExhaustedCooldownPeriod =
      opts.resourceExhaustedCooldownPeriod ?? 5000;
    this.telemetry = new TelemetryManager({
      enableBuiltInMetrics: opts.enableBuiltInMetrics,
      applicationName: opts.applicationName,
      computePlatform: opts.computePlatform,
      universeDomain: opts.universeDomain,
      sqlAdminAPIEndpoint: opts.sqlAdminAPIEndpoint,
      sqlDataEndpoint: opts.sqlDataEndpoint,
      userAgent: opts.userAgent,
      metricsAuth: this.sqlAdminFetcher.metricsAuth,
      usedDefaultCredentials: this.sqlAdminFetcher.usedDefaultCredentials,
    });
  }

  private recordDialFailure(
    recorder: MetricRecorder,
    authType: AuthTypes | undefined,
    ipType: IpAddressTypes,
    startTimeMs: number,
    err: unknown,
    isRefresh = false
  ): void {
    const [connectionPart, attemptStatus] = classifyDialError(err, isRefresh);
    const attrs: MetricAttributes = {
      authType,
      ipType,
      dialStatus: CONNECT_ERROR,
      connectionPart,
      attemptStatus,
    };
    recorder.recordConnectLatencies(attrs, Date.now() - startTimeMs);
    recorder.recordOpenConnectionCount(attrs);
  }

  private getConnectionRecorder(
    instanceInfo: InstanceConnectionInfo,
    databaseVersion?: string,
    sqlDataEndpoint?: string
  ): MetricRecorder {
    if (this.telemetry.isBlockedByCustomEndpoint(sqlDataEndpoint)) {
      return new NullMetricRecorder();
    }
    return this.telemetry.getRecorder(
      instanceInfo.projectId,
      instanceInfo.regionId,
      instanceInfo.instanceId,
      detectDatabaseEngineType(databaseVersion)
    );
  }

  private getSqlDataState(connectionName: string): SqlDataState {
    let state = this.sqlDataStates.get(connectionName);
    if (!state) {
      state = {
        allowed: true,
        cooldownUntil: 0,
        backoffCounter: 0,
      };
      this.sqlDataStates.set(connectionName, state);
    }
    return state;
  }

  // Connector.getOptions is a method that accepts a Cloud SQL instance
  // connection name along with the connection type and returns an object
  // that can be used to configure a driver to be used with Cloud SQL. e.g:
  //
  // const connector = new Connector()
  // const opts = await connector.getOptions({
  //   ipType: 'PUBLIC',
  //   instanceConnectionName: 'PROJECT:REGION:INSTANCE',
  // });
  // const pool = new Pool(opts)
  // const res = await pool.query('SELECT * FROM pg_catalog.pg_tables;')
  async getOptions(opts: ConnectionOptions): Promise<DriverOptions> {
    const {instances} = this;
    if (instances.isClosed()) {
      throw new CloudSQLConnectorError({
        code: 'ERRCLOSED',
        message: 'The connector was closed.',
      });
    }

    const skipMetricsForCall = this.telemetry.isBlockedByCustomEndpoint(
      opts.sqlDataEndpoint
    );
    if (!skipMetricsForCall) {
      await this.telemetry.ensureInitialized();
      if (instances.isClosed()) {
        throw new CloudSQLConnectorError({
          code: 'ERRCLOSED',
          message: 'The connector was closed.',
        });
      }
    }
    const startTimeMs = Date.now();

    const instanceInfo = await resolveInstanceName(
      opts.instanceConnectionName,
      opts.domainName,
      this.sqlAdminFetcher
    );
    const connectionName = `${instanceInfo.projectId}:${instanceInfo.regionId}:${instanceInfo.instanceId}`;
    const recorder = this.getConnectionRecorder(
      instanceInfo,
      undefined,
      opts.sqlDataEndpoint
    );

    let ipType = opts.ipType || IpAddressTypes.PUBLIC;

    const state = this.getSqlDataState(connectionName);

    if (ipType === IpAddressTypes.SQL_DATA) {
      if (!state.allowed) {
        const cachedFallback = this.sqlDataFallbackIpTypes.get(connectionName);
        if (cachedFallback) {
          ipType = cachedFallback;
        } else {
          try {
            ipType = await this.getFallbackIpType(instanceInfo);
          } catch (err) {
            this.recordDialFailure(
              recorder,
              opts.authType,
              IpAddressTypes.SQL_DATA,
              startTimeMs,
              err,
              true
            );
            throw err;
          }
        }
      } else if (state.cooldownUntil && Date.now() < state.cooldownUntil) {
        const err = new CloudSQLConnectorError({
          message: `Resource exhausted: cooldown active for ${connectionName}`,
          code: 'ERESOURCEEXHAUSTED',
          errors: state.lastErr ? [state.lastErr] : [],
        });
        this.recordDialFailure(
          recorder,
          opts.authType,
          IpAddressTypes.SQL_DATA,
          startTimeMs,
          err
        );
        throw err;
      }
    }

    const resolvedOpts: ConnectionOptions = {
      ...opts,
      ipType,
    };

    if (ipType === IpAddressTypes.SQL_DATA) {
      let sqlDataMetadataRefresh = false;
      try {
        if (instanceInfo.domainName) {
          sqlDataMetadataRefresh = true;
          const verifiedDbVersion =
            await this.verifySqlDataDomainName(instanceInfo);
          if (verifiedDbVersion) {
            this.getConnectionRecorder(
              instanceInfo,
              verifiedDbVersion,
              opts.sqlDataEndpoint
            );
          }
        }
        if (resolvedOpts.domainName) {
          sqlDataMetadataRefresh = true;
          await instances.loadInstance(resolvedOpts);
          const loadedSqlDataInstance =
            instances.getEntry(resolvedOpts)?.instance;
          if (loadedSqlDataInstance?.databaseVersion) {
            this.getConnectionRecorder(
              instanceInfo,
              loadedSqlDataInstance.databaseVersion,
              opts.sqlDataEndpoint
            );
          }
        }
        sqlDataMetadataRefresh = false;
        return await this.developerEditionOptions(
          connectionName,
          instances,
          resolvedOpts,
          instanceInfo
        );
      } catch (err) {
        const currentRecorder = this.getConnectionRecorder(
          instanceInfo,
          undefined,
          opts.sqlDataEndpoint
        );
        this.recordDialFailure(
          currentRecorder,
          opts.authType,
          IpAddressTypes.SQL_DATA,
          startTimeMs,
          err,
          sqlDataMetadataRefresh
        );
        throw err;
      }
    }

    try {
      await instances.loadInstance(resolvedOpts);
    } catch (err) {
      const currentRecorder = this.getConnectionRecorder(
        instanceInfo,
        undefined,
        opts.sqlDataEndpoint
      );
      this.recordDialFailure(
        currentRecorder,
        opts.authType,
        ipType,
        startTimeMs,
        err,
        true
      );
      throw err;
    }

    const loadedInstance = instances.getEntry(resolvedOpts)?.instance;
    if (loadedInstance?.databaseVersion) {
      this.getConnectionRecorder(
        instanceInfo,
        loadedInstance.databaseVersion,
        opts.sqlDataEndpoint
      );
    }

    return {
      stream: () =>
        this.createDirectSocket(instances, resolvedOpts, instanceInfo),
    };
  }

  private async verifySqlDataDomainName(
    instanceInfo: InstanceConnectionInfo
  ): Promise<string | undefined> {
    if (!instanceInfo.domainName) {
      return undefined;
    }
    const connectionName = `${instanceInfo.projectId}:${instanceInfo.regionId}:${instanceInfo.instanceId}`;
    const now = Date.now();
    const cached = this.sqlDataDnsNamesCache.get(connectionName);
    if (
      cached &&
      now < cached.expiry &&
      isAuthorizedDomainName(
        instanceInfo.domainName,
        cached.dnsNames,
        cached.dnsName
      )
    ) {
      return cached.databaseVersion;
    }

    const metadata =
      await this.sqlAdminFetcher.getInstanceMetadata(instanceInfo);
    if (
      !isAuthorizedDomainName(
        instanceInfo.domainName,
        metadata.dnsNames,
        metadata.dnsName
      )
    ) {
      throw new CloudSQLConnectorError({
        message:
          `Configured domain name ${instanceInfo.domainName} is not ` +
          `listed in the instance metadata for ${connectionName}`,
        code: 'EBADSQLADMINVERIFYCERT',
      });
    }

    this.sqlDataDnsNamesCache.set(connectionName, {
      dnsNames: metadata.dnsNames || [],
      dnsName: metadata.dnsName || '',
      databaseVersion: metadata.databaseVersion,
      expiry: Date.now() + SQL_DATA_DOMAIN_CACHE_TTL_MS,
    });
    return metadata.databaseVersion;
  }

  private async getFallbackIpType(
    instanceInfo: InstanceConnectionInfo
  ): Promise<IpAddressTypes> {
    const metadata =
      await this.sqlAdminFetcher.getInstanceMetadata(instanceInfo);
    if (metadata.databaseVersion) {
      this.telemetry.getRecorder(
        instanceInfo.projectId,
        instanceInfo.regionId,
        instanceInfo.instanceId,
        detectDatabaseEngineType(metadata.databaseVersion)
      );
    }
    if (metadata.ipAddresses.private) {
      return IpAddressTypes.PRIVATE;
    }
    if (metadata.ipAddresses.psc) {
      return IpAddressTypes.PSC;
    }
    if (metadata.ipAddresses.public) {
      return IpAddressTypes.PUBLIC;
    }
    return IpAddressTypes.PUBLIC;
  }

  private createDirectSocket(
    instances: CloudSQLInstanceMap,
    opts: ConnectionOptions,
    resolvedInstanceInfo?: InstanceConnectionInfo
  ): Socket {
    const startTimeMs = Date.now();
    const resolvedIpType = opts.ipType || IpAddressTypes.PUBLIC;
    const getRec = (
      info?: InstanceConnectionInfo,
      dbVersion?: string
    ): MetricRecorder | undefined => {
      const target = info || resolvedInstanceInfo;
      if (!target) {
        return undefined;
      }
      return this.getConnectionRecorder(
        target,
        dbVersion,
        opts.sqlDataEndpoint
      );
    };

    if (instances.isClosed()) {
      const err = new CloudSQLConnectorError({
        code: 'ERRCLOSED',
        message: 'The connector was closed.',
      });
      const rec = getRec();
      if (rec) {
        this.recordDialFailure(
          rec,
          opts.authType,
          resolvedIpType,
          startTimeMs,
          err
        );
      }
      return createFailingSocket(err);
    }

    const entry = instances.getEntry(opts);
    if (
      !entry ||
      entry.isPending() ||
      entry.err ||
      entry.instance?.isClosed?.()
    ) {
      instances.reloadInstance(opts);
      const err =
        entry?.err ??
        new CloudSQLConnectorError({
          message: `Refreshing connection info for instance: ${
            opts.instanceConnectionName || opts.domainName
          }`,
          code: 'ENOINSTANCEINFO',
        });
      const rec = getRec();
      if (rec) {
        this.recordDialFailure(
          rec,
          opts.authType,
          resolvedIpType,
          startTimeMs,
          err,
          Boolean(entry?.err)
        );
      }
      return createFailingSocket(err);
    }

    const cloudSqlInstance = instances.getInstance(opts);

    const {
      instanceInfo,
      ephemeralCert,
      host,
      port,
      privateKey,
      serverCaCert,
      serverCaMode,
      dnsName,
      dnsNames,
      databaseVersion,
    } = cloudSqlInstance;

    const recorder = getRec(instanceInfo, databaseVersion);

    if (
      instanceInfo &&
      ephemeralCert &&
      host &&
      port &&
      privateKey &&
      serverCaCert
    ) {
      const tlsSocket = getSocket({
        instanceInfo,
        ephemeralCert,
        host,
        port,
        privateKey,
        serverCaCert,
        serverCaMode,
        instanceDnsName: dnsName,
        instanceDnsNames: dnsNames,
        serverName: instanceInfo.domainName || dnsName, // use the configured domain name, or the instance dnsName.
        databaseVersion,
        onCnFallback: (domainName, icn) =>
          this.warnCnFallbackOnce(domainName, icn),
      });

      let connected = false;
      let attemptRecorded = false;
      let closeRecorded = false;
      let openTimeMs = 0;
      const okAttrs: MetricAttributes = {
        authType: opts.authType,
        ipType: resolvedIpType,
        dialStatus: CONNECT_SUCCESS,
        connectionPart: '',
        attemptStatus: CONNECT_SUCCESS,
      };

      const recordClose = () => {
        this.openCloseHooks.delete(recordClose);
        if (connected && !closeRecorded && recorder) {
          closeRecorded = true;
          recorder.recordClosedConnection(okAttrs);
          recorder.recordClosedConnectionCount(okAttrs);
          recorder.recordConnectionDuration(
            okAttrs,
            (Date.now() - openTimeMs) / 1000
          );
        }
      };

      tlsSocket.once('error', err => {
        cloudSqlInstance.forceRefresh();
        if (!attemptRecorded && recorder) {
          attemptRecorded = true;
          this.recordDialFailure(
            recorder,
            opts.authType,
            resolvedIpType,
            startTimeMs,
            err
          );
        }
      });
      tlsSocket.once('secureConnect', async () => {
        cloudSqlInstance.setEstablishedConnection();
        if (!attemptRecorded && recorder) {
          attemptRecorded = true;
          connected = true;
          openTimeMs = Date.now();
          this.openCloseHooks.add(recordClose);
          recorder.recordOpenConnection(okAttrs);
          recorder.recordConnectLatencies(okAttrs, openTimeMs - startTimeMs);
          recorder.recordOpenConnectionCount(okAttrs);
        }
      });
      tlsSocket.once('close', recordClose);

      cloudSqlInstance.addSocket(tlsSocket);

      return tlsSocket;
    }

    const badErr = new CloudSQLConnectorError({
      message: 'Invalid Cloud SQL Instance info',
      code: 'EBADINSTANCEINFO',
    });
    if (recorder) {
      this.recordDialFailure(
        recorder,
        opts.authType,
        resolvedIpType,
        startTimeMs,
        badErr
      );
    }
    throw badErr;
  }

  private warnCnFallbackOnce(
    domainName: string,
    instanceConnectionName: string
  ): void {
    const key = `${normalizeDnsName(domainName)}\0${instanceConnectionName}`;
    if (this.warnedCnFallbackKeys.has(key)) {
      return;
    }
    this.warnedCnFallbackKeys.add(key);
    console.warn(formatCnFallbackWarning(domainName, instanceConnectionName));
  }

  private async developerEditionOptions(
    connectionName: string,
    instances: CloudSQLInstanceMap,
    opts: ConnectionOptions,
    instanceInfo: InstanceConnectionInfo
  ): Promise<DriverOptions> {
    const state = this.getSqlDataState(connectionName);
    const cooldownPeriod =
      opts.resourceExhaustedCooldownPeriod ??
      this.resourceExhaustedCooldownPeriod;

    if (instances.isClosed()) {
      throw new CloudSQLConnectorError({
        code: 'ERRCLOSED',
        message: 'The connector was closed.',
      });
    }

    let tunnel = this.sqlDataTunnels.get(connectionName);
    if (!tunnel) {
      const getDirectSocket = async () => {
        const fallbackStartMs = Date.now();
        let fallbackIpType: IpAddressTypes | undefined;
        let fallbackOpts: ConnectionOptions;
        try {
          fallbackIpType = await this.getFallbackIpType(instanceInfo);
          this.sqlDataFallbackIpTypes.set(connectionName, fallbackIpType);
          fallbackOpts = {
            ...opts,
            ipType: fallbackIpType,
          };
          await instances.loadInstance(fallbackOpts);
        } catch (err) {
          const fallbackRecorder = this.getConnectionRecorder(
            instanceInfo,
            undefined,
            opts.sqlDataEndpoint
          );
          this.recordDialFailure(
            fallbackRecorder,
            opts.authType,
            fallbackIpType ?? IpAddressTypes.SQL_DATA,
            fallbackStartMs,
            err,
            true
          );
          throw err;
        }
        return this.createDirectSocket(instances, fallbackOpts, instanceInfo);
      };

      tunnel = new SqlDataClient({
        instanceConnectionName: connectionName,
        auth: this.sqlAdminFetcher.adminAuth,
        endpoint: opts.sqlDataEndpoint || this.sqlDataEndpoint,
        universeDomain: this.universeDomain,
        streamTimeout: opts.sqlDataStreamTimeout || this.sqlDataStreamTimeout,
        keepAliveTimeMs:
          opts.sqlDataKeepAliveTimeMs || this.sqlDataKeepAliveTimeMs,
        keepAliveTimeoutMs:
          opts.sqlDataKeepAliveTimeoutMs || this.sqlDataKeepAliveTimeoutMs,
        getDirectSocket,
        onUnsupported: () => {
          state.allowed = false;
        },
        onResourceExhausted: (err: Error) => {
          if (state.backoffCounter < 5) {
            state.backoffCounter++;
          }
          const backoff = cooldownBackoff(cooldownPeriod, state.backoffCounter);
          state.cooldownUntil = Date.now() + backoff;
          state.lastErr = err;
        },
        onSuccess: () => {
          state.backoffCounter = 0;
          state.cooldownUntil = 0;
          state.lastErr = undefined;
        },
      });
      this.sqlDataTunnels.set(connectionName, tunnel);
    }

    try {
      await tunnel.start();
    } catch (err) {
      if (instances.isClosed()) {
        this.sqlDataTunnels.delete(connectionName);
        await tunnel.close().catch(() => undefined);
      }
      throw err;
    }

    if (instances.isClosed()) {
      this.sqlDataTunnels.delete(connectionName);
      await tunnel.close().catch(() => undefined);
      throw new CloudSQLConnectorError({
        code: 'ERRCLOSED',
        message: 'The connector was closed.',
      });
    }

    return {
      stream: () => {
        if (!state.allowed) {
          const fallbackIpType =
            this.sqlDataFallbackIpTypes.get(connectionName) ||
            IpAddressTypes.PUBLIC;
          const fallbackOpts: ConnectionOptions = {
            ...opts,
            ipType: fallbackIpType,
          };
          return this.createDirectSocket(instances, fallbackOpts, instanceInfo);
        }

        const dialStartMs = Date.now();
        const dialRecorder = this.getConnectionRecorder(
          instanceInfo,
          undefined,
          opts.sqlDataEndpoint
        );
        if (state.cooldownUntil && dialStartMs < state.cooldownUntil) {
          const err = new CloudSQLConnectorError({
            message: `Resource exhausted: cooldown active for ${connectionName}`,
            code: 'ERESOURCEEXHAUSTED',
            errors: state.lastErr ? [state.lastErr] : [],
          });
          this.recordDialFailure(
            dialRecorder,
            opts.authType,
            IpAddressTypes.SQL_DATA,
            dialStartMs,
            err
          );
          throw err;
        }

        let attemptRecorded = false;
        let opened = false;
        let closeRecorded = false;
        let openTimeMs = 0;
        const okAttrs: MetricAttributes = {
          authType: opts.authType,
          ipType: IpAddressTypes.SQL_DATA,
          dialStatus: CONNECT_SUCCESS,
          connectionPart: '',
          attemptStatus: CONNECT_SUCCESS,
        };
        const recordSuccess = () => {
          if (attemptRecorded) {
            return;
          }
          attemptRecorded = true;
          opened = true;
          openTimeMs = Date.now();
          this.openCloseHooks.add(recordClose);
          dialRecorder.recordOpenConnection(okAttrs);
          dialRecorder.recordConnectLatencies(
            okAttrs,
            openTimeMs - dialStartMs
          );
          dialRecorder.recordOpenConnectionCount(okAttrs);
        };
        const recordFailure = (err: Error) => {
          if (attemptRecorded) {
            return;
          }
          attemptRecorded = true;
          this.recordDialFailure(
            dialRecorder,
            opts.authType,
            IpAddressTypes.SQL_DATA,
            dialStartMs,
            err
          );
        };
        const recordClose = (cleanCallerClose = false) => {
          this.openCloseHooks.delete(recordClose);
          if (cleanCallerClose) {
            recordSuccess();
          }
          if (!opened || closeRecorded) {
            return;
          }
          closeRecorded = true;
          dialRecorder.recordClosedConnection(okAttrs);
          dialRecorder.recordClosedConnectionCount(okAttrs);
          dialRecorder.recordConnectionDuration(
            okAttrs,
            (Date.now() - openTimeMs) / 1000
          );
        };

        const socket = tunnel.connect({
          onSuccess: recordSuccess,
          onInitialError: recordFailure,
          onFallbackError: recordFailure,
          onClose: recordClose,
        });
        socket.setKeepAlive(true, 30 * 1000);

        if (opts.domainName) {
          const cloudSqlInstance = instances.getEntry(opts)?.instance;
          if (cloudSqlInstance && !cloudSqlInstance.isClosed?.()) {
            socket.once('connect', () => {
              cloudSqlInstance.setEstablishedConnection();
            });
            socket.once('error', () => {
              cloudSqlInstance.forceRefresh();
            });

            cloudSqlInstance.addSocket(socket);
          } else {
            instances.reloadInstance(opts);
          }
        }

        socket.connect = () => socket;

        return socket;
      },
    };
  }

  async getTediousOptions({
    authType,
    ipType,
    instanceConnectionName,
  }: ConnectionOptions): Promise<TediousDriverOptions> {
    if (authType === AuthTypes.IAM) {
      throw new CloudSQLConnectorError({
        message: 'Tedious does not support Auto IAM DB Authentication',
        code: 'ENOIAM',
      });
    }
    const driverOptions = await this.getOptions({
      authType,
      ipType,
      instanceConnectionName,
    });
    return {
      async connector() {
        return driverOptions.stream();
      },
      // note: the connector handles a secured encrypted connection
      // with that in mind, the driver encryption is disabled here
      encrypt: false,
    };
  }

  // Connector.startLocalProxy is an alternative to Connector.getOptions that
  // creates a local Unix domain socket to listen and proxy data to and from a
  // Cloud SQL instance. Can be used alongside a database driver or ORM e.g:
  //
  // const path = resolve('.s.PGSQL.5432'); // postgres-required socket filename
  // const connector = new Connector();
  // await connector.startLocalProxy({
  //   instanceConnectionName,
  //   ipType: 'PUBLIC',
  //   listenOptions: {path},
  // });
  // const datasourceUrl =
  //  `postgresql://${user}@localhost/${database}?host=${process.cwd()}`;
  // const prisma = new PrismaClient({ datasourceUrl });
  async startLocalProxy({
    authType,
    ipType,
    instanceConnectionName,
    listenOptions,
  }: SocketConnectionOptions): Promise<void> {
    const {stream} = await this.getOptions({
      authType,
      ipType,
      instanceConnectionName,
    });

    // Opens a local server that listens
    // to the location defined by `listenOptions`
    const server = createServer();
    this.localProxies.add(server);

    /* c8 ignore next 3 */
    server.once('error', err => {
      console.error(err);
    });

    server.once('close', () => {
      this.localProxies.delete(server);
    });

    // When a connection is established, pipe data from the
    // local proxy server to the secure TCP Socket and vice-versa.
    server.on('connection', c => {
      const s = stream();
      this.sockets.add(s);
      this.sockets.add(c);
      s.once('error', () => {
        c.destroy();
      });
      s.once('close', () => {
        this.sockets.delete(s);
      });
      c.once('close', () => {
        this.sockets.delete(c);
      });
      c.pipe(s);
      s.pipe(c);
    });

    const listen = promisify(server.listen) as Function;
    await listen.call(server, {
      path: listenOptions.path,
      readableAll: listenOptions.readableAll,
      writableAll: listenOptions.writableAll,
    });
  }

  private closeSyncResources(): SqlDataClient[] {
    this.instances.close();
    for (const instance of this.instances.values()) {
      // Instances whose initial refresh failed stay cached here, so this
      // promise can already be rejected. The caller has seen that error
      // through getOptions, so closing must not re-raise it.
      instance.promise.then(
        inst => inst?.close(),
        () => undefined
      );
    }
    for (const server of this.localProxies) {
      server.close();
    }
    for (const socket of this.sockets) {
      socket.destroy();
    }
    const tunnels = Array.from(this.sqlDataTunnels.values());
    this.sqlDataTunnels.clear();
    this.sqlDataDnsNamesCache.clear();
    return tunnels;
  }

  private drainOpenCloseHooks(): void {
    for (const hook of [...this.openCloseHooks]) {
      hook();
    }
    this.openCloseHooks.clear();
  }

  // Clear up the event loop from the internal cloud sql
  // instances timeout callbacks that refreshs instance info.
  //
  // Also clear up any local proxy servers and socket connections,
  // and kick off a bounded best-effort flush of built-in metrics.
  close(): void {
    if (this.closePromise) {
      return;
    }
    const tunnels = this.closeSyncResources();
    for (const tunnel of tunnels) {
      void tunnel.close();
    }
    this.drainOpenCloseHooks();
    void this.telemetry.shutdown();
  }

  /**
   * Closes the connector, tears down open local proxies and SQL Data tunnels,
   * and awaits the bounded final flush of built-in Cloud Monitoring metrics.
   * Safe to call concurrently or repeatedly.
   */
  closeAsync(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closePromise = this.doCloseAsync();
    return this.closePromise;
  }

  private async doCloseAsync(): Promise<void> {
    const tunnels = this.closeSyncResources();
    if (tunnels.length > 0) {
      await Promise.allSettled(tunnels.map(t => t.close()));
    }
    this.drainOpenCloseHooks();
    await this.telemetry.shutdown();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.closeAsync();
  }
}
