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

import tls from 'node:tls';
import {InstanceConnectionInfo} from './instance-connection-info';
import {SslCert} from './ssl-cert';
import {CloudSQLConnectorError} from './errors';

const DEFAULT_KEEP_ALIVE_DELAY_MS = 30 * 1000;
const GOOGLE_MANAGED_INTERNAL_CA = 'GOOGLE_MANAGED_INTERNAL_CA';
const CA_MODE_UNSPECIFIED = 'CA_MODE_UNSPECIFIED';
// TODO: Remove this temporary pattern once ConnectSettings.dnsNames
// includes SQL Server Enterprise Plus globalPrimaryDnsName in production.
const SQL_SERVER_GLOBAL_PRIMARY_DNS_PATTERN =
  /^primary\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.global\.sql-psa(?:-autopush)?\.goog$/;
const REGIONAL_CLOUD_SQL_DNS_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.sql(?:-psa|-psc)?(?:-autopush)?\.goog$/;
// Matches Google-managed Cloud SQL DNS suffixes across prod and staging
// environments (e.g., *.sql.goog, *.sql-psc.goog, *.global.sql-psc.goog,
// *.sql-psa.goog, *.global.sql-psa.goog, *.sql-psa-autopush.goog).
const GOOGLE_MANAGED_CLOUD_SQL_DNS_PATTERN =
  /^[^.\s]+(?:\.[^.\s]+)*\.sql(?:-[a-z0-9-]+)?\.goog$/;

export interface SocketOptions {
  ephemeralCert: SslCert;
  host: string;
  port: number;
  instanceInfo: InstanceConnectionInfo;
  privateKey: string;
  serverCaCert: SslCert;
  serverCaMode?: string;
  instanceDnsName: string;
  instanceDnsNames?: string[];
  serverName: string;
  databaseVersion?: string;
  onCnFallback?: (domainName: string, instanceConnectionName: string) => void;
}

function isCasManagedCertificate(serverCaMode?: string): boolean {
  return (
    Boolean(serverCaMode) &&
    serverCaMode !== GOOGLE_MANAGED_INTERNAL_CA &&
    serverCaMode !== CA_MODE_UNSPECIFIED
  );
}

function stripTrailingDot(name: string): string {
  if (name.endsWith('.')) {
    return name.slice(0, -1);
  }
  return name;
}

export function normalizeDnsName(name: string): string {
  return stripTrailingDot(name).toLowerCase();
}

export function formatCnFallbackWarning(
  domainName: string,
  instanceConnectionName: string
): string {
  return (
    `Insecure DNS configuration for "${domainName}" on Cloud SQL instance "${instanceConnectionName}": ` +
    'server certificate could not verify the configured hostname and fell back to Subject CN. ' +
    'To secure this connection, configure a custom SAN using CUSTOMER_MANAGED_CAS_CA or ' +
    'connect using an instance connection name or Google-managed DNS name.'
  );
}

function defaultWarnCnFallback(
  domainName: string,
  instanceConnectionName: string
): void {
  console.warn(formatCnFallbackWarning(domainName, instanceConnectionName));
}

/**
 * Reports whether name is under a Google-managed Cloud SQL DNS suffix
 * (e.g. *.sql.goog, *.sql-psc.goog, *.sql-psa.goog).
 */
export function isGoogleManagedCloudSqlDomain(name: string): boolean {
  const normalized = stripTrailingDot(name).toLowerCase();
  if (!normalized) {
    return false;
  }
  return GOOGLE_MANAGED_CLOUD_SQL_DNS_PATTERN.test(normalized);
}

export function isAuthorizedDomainName(
  domainName: string,
  instanceDnsNames?: string[],
  instanceDnsName?: string
): boolean {
  const normalizedDomain = stripTrailingDot(domainName).toLowerCase();
  if (!normalizedDomain) {
    return false;
  }

  let allowedNames: string[] = [];
  if (instanceDnsNames && instanceDnsNames.length > 0) {
    allowedNames = instanceDnsNames;
  } else if (instanceDnsName) {
    allowedNames = [instanceDnsName];
  }

  for (const allowed of allowedNames) {
    if (!allowed) {
      continue;
    }
    const normalizedAllowed = stripTrailingDot(allowed).toLowerCase();
    if (normalizedAllowed && normalizedAllowed === normalizedDomain) {
      return true;
    }
  }
  return false;
}

/**
 * Temporary exception allowing SQL Server Enterprise Plus PSA globalPrimaryDnsName
 * write endpoints before ConnectSettings.dnsNames includes them in production.
 *
 * TODO: Remove this temporary exception once ConnectSettings.dnsNames includes
 * globalPrimaryDnsName in production.
 */
function isTemporarySqlServerGlobalPrimaryException(
  domainName: string,
  databaseVersion: string | undefined,
  instanceDnsNames: string[] | undefined,
  instanceDnsName: string | undefined,
  isCas: boolean
): boolean {
  if (
    !databaseVersion ||
    !databaseVersion.toUpperCase().startsWith('SQLSERVER')
  ) {
    return false;
  }
  const normalizedDomain = normalizeDnsName(domainName);
  if (!normalizedDomain) {
    return false;
  }
  const match = SQL_SERVER_GLOBAL_PRIMARY_DNS_PATTERN.exec(normalizedDomain);
  if (!match) {
    return false;
  }
  const targetProjectLabel = match[1];

  const candidates: string[] = [];
  if (instanceDnsNames) {
    for (const name of instanceDnsNames) {
      if (name) {
        candidates.push(name);
      }
    }
  }
  if (instanceDnsName) {
    candidates.push(instanceDnsName);
  }

  let hasRegionalDnsName = false;
  for (const candidate of candidates) {
    const normalizedCandidate = normalizeDnsName(candidate);
    if (!normalizedCandidate) {
      continue;
    }
    const regionalMatch =
      REGIONAL_CLOUD_SQL_DNS_PATTERN.exec(normalizedCandidate);
    if (!regionalMatch || regionalMatch[2] === 'global') {
      continue;
    }
    hasRegionalDnsName = true;
    if (regionalMatch[1] === targetProjectLabel) {
      return true;
    }
  }

  if (hasRegionalDnsName) {
    return false;
  }
  return !isCas;
}

/**
 * validateCertificate implements custom TLS verification logic to gracefully and securely
 * handle deviations from standard TLS hostname verification in existing Cloud SQL instance server
 * certificates.
 *
 *
 * @param instanceInfo the instance connection name
 * @param instanceDnsName the instance's primary DNS name according to instance metadata
 * @param serverName the dns name from the connector configuration or instance metadata
 * @param instanceDnsNames all authoritative DNS names from instance metadata
 * @param serverCaMode the instance's server CA mode from instance metadata
 *
 * This is run AFTER the NodeJS TLS library has validated the CA for the
 * server certificate.
 *
 * <p>This is the verification algorithm:
 *
 * <ol>
 *   <li>Verify the server cert CA, using the CA certs from the instance metadata. Reject the
 *       certificate if the CA is invalid.
 *   <li>If the connector was configured with a domain name, verify that the domain name appears
 *       in the resolved target instance's authoritative metadata DNS names (from dnsNames,
 *       legacy dnsName, or customSubjectAlternativeNames).
 *       <ul>
 *         <li>If authorized, check that the server cert contains a SubjectAlternativeName matching
 *             the configured domain name (falling back to Subject.CN if not yet rotated).
 *         <li>If not authorized on a CAS-managed instance, or if the configured domain name
 *             is a Google-managed Cloud SQL domain (*.sql*.goog), reject the certificate
 *             immediately regardless of serverCaMode.
 *         <li>If not authorized on a legacy GOOGLE_MANAGED_INTERNAL_CA instance (per-instance CA)
 *             for a customer-managed custom domain, skip SAN matching and fall back strictly
 *             to checking Subject.CN.
 *       </ul>
 *   <li>Otherwise, if the instance metadata contains a DNS name, check that the server cert
 *       contains a SubjectAlternativeName matching that DNS name, falling back to Subject.CN
 *       if Subject.CN is present and matches the instance connection name.
 * </ol>
 */
export function validateCertificate(
  instanceInfo: InstanceConnectionInfo,
  instanceDnsName: string,
  serverName: string,
  instanceDnsNames?: string[],
  serverCaMode?: string,
  databaseVersion?: string,
  onCnFallback?: (domainName: string, instanceConnectionName: string) => void
) {
  const warnCnFallback = onCnFallback ?? defaultWarnCnFallback;
  const isCas = isCasManagedCertificate(serverCaMode);
  return (hostname: string, cert: tls.PeerCertificate): Error | undefined => {
    if (!cert) {
      return new CloudSQLConnectorError({
        message: 'Certificate missing',
        code: 'ENOSQLADMINVERIFYCERT',
      });
    }

    const icn =
      `${instanceInfo.projectId}:${instanceInfo.regionId}:` +
      `${instanceInfo.instanceId}`;

    if (instanceInfo.domainName) {
      const authorized = isAuthorizedDomainName(
        instanceInfo.domainName,
        instanceDnsNames,
        instanceDnsName
      );
      const tempSqlServerException =
        !authorized &&
        isTemporarySqlServerGlobalPrimaryException(
          instanceInfo.domainName,
          databaseVersion,
          instanceDnsNames,
          instanceDnsName,
          isCas
        );
      if (!authorized && !tempSqlServerException) {
        if (isCas || isGoogleManagedCloudSqlDomain(instanceInfo.domainName)) {
          return new CloudSQLConnectorError({
            message:
              `Configured domain name ${instanceInfo.domainName} is not ` +
              `listed in the instance metadata for ${icn}`,
            code: 'EBADSQLADMINVERIFYCERT',
          });
        }
        const cnErr = checkCn(instanceInfo, cert);
        if (!cnErr) {
          warnCnFallback(instanceInfo.domainName, icn);
        }
        return cnErr;
      }

      const expectedDomain = stripTrailingDot(instanceInfo.domainName);
      const err = tls.checkServerIdentity(expectedDomain, cert);
      if (err) {
        // Require a strict SAN match without Subject.CN fallback for the
        // temporary SQL Server globalPrimaryDnsName exception and for
        // CAS-managed certificates.
        if (tempSqlServerException || isCas) {
          return err;
        }
        const cnErr = checkCn(instanceInfo, cert);
        if (cnErr) {
          return err;
        }
        warnCnFallback(instanceInfo.domainName, icn);
      }
      return undefined;
    }

    if (
      !instanceDnsName &&
      (!instanceDnsNames || instanceDnsNames.length === 0)
    ) {
      if (isCas) {
        return new CloudSQLConnectorError({
          message: `Instance metadata has no DNS name for ${icn}`,
          code: 'EBADSQLADMINVERIFYCERT',
        });
      }
      return checkCn(instanceInfo, cert);
    }

    const expectedName = stripTrailingDot(
      serverName ||
        instanceDnsName ||
        (instanceDnsNames && instanceDnsNames[0]) ||
        ''
    );
    if (!expectedName) {
      if (isCas) {
        return new CloudSQLConnectorError({
          message: `Instance metadata has no DNS name for ${icn}`,
          code: 'EBADSQLADMINVERIFYCERT',
        });
      }
      return checkCn(instanceInfo, cert);
    }

    const err = tls.checkServerIdentity(expectedName, cert);
    if (err) {
      if (isCas) {
        return err;
      }
      const cnErr = checkCn(instanceInfo, cert);
      if (cnErr) {
        return err;
      }
    }

    return undefined;
  };
}

function checkCn(
  instanceInfo: InstanceConnectionInfo,
  cert: tls.PeerCertificate
) {
  const expectedCN = `${instanceInfo.projectId}:${instanceInfo.instanceId}`;
  if (!cert.subject || !cert.subject.CN) {
    return new CloudSQLConnectorError({
      message: `Certificate missing CN, expected ${expectedCN}`,
      code: 'ENOSQLADMINVERIFYCERT',
    });
  }
  if (cert.subject.CN && cert.subject.CN !== expectedCN) {
    return new CloudSQLConnectorError({
      message: `Certificate had CN ${cert.subject.CN}, expected ${expectedCN}`,
      code: 'EBADSQLADMINVERIFYCERT',
    });
  }
  return undefined;
}

export function getSocket(
  {
    ephemeralCert,
    host,
    port,
    instanceInfo,
    privateKey,
    serverCaCert,
    serverCaMode,
    instanceDnsName,
    instanceDnsNames,
    serverName,
    databaseVersion,
    onCnFallback,
  }: SocketOptions,
  onSecureConnect?: () => void
): tls.TLSSocket {
  const socketOpts = {
    host,
    port,
    secureContext: tls.createSecureContext({
      ca: serverCaCert.cert,
      cert: ephemeralCert.cert,
      key: privateKey,
      minVersion: 'TLSv1.3',
    }),
    // This checks the provided serverName against the server certificate. It
    // is called after the TLS CA chain is validated.
    checkServerIdentity: validateCertificate(
      instanceInfo,
      instanceDnsName,
      serverName,
      instanceDnsNames,
      serverCaMode,
      databaseVersion,
      onCnFallback
    ),
  };
  const tlsSocket = tls.connect(socketOpts, onSecureConnect);
  tlsSocket.setKeepAlive(true, DEFAULT_KEEP_ALIVE_DELAY_MS);
  // overrides the stream.connect method since the stream is already
  // connected and some drivers might try to call it internally
  tlsSocket.connect = () => tlsSocket;
  return tlsSocket;
}
