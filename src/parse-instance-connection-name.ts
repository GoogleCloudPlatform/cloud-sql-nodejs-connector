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

import {InstanceConnectionInfo} from './instance-connection-info';
import {CloudSQLConnectorError} from './errors';
import {resolveTxtRecord, resolveCnameRecord} from './dns-lookup';

export const INSTANCE_DNS_NAME_PATTERN =
  /^([a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]{0,61}[a-zA-Z0-9])\.([a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]{0,61}[a-zA-Z0-9])\.([a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]{0,61}[a-zA-Z0-9])\.(sql|sql-psa|sql-psc)\.goog\.?$/;

export interface DNSFetcher {
  resolveConnectSettings(region: string, dnsName: string): Promise<string>;
}

export function parseInstanceDNSName(dnsName: string): {
  instanceLabel: string;
  projectLabel: string;
  region: string;
  suffix: string;
  ok: boolean;
} {
  const name = dnsName.toLowerCase();
  const match = name.match(INSTANCE_DNS_NAME_PATTERN);
  if (!match) {
    return {
      instanceLabel: '',
      projectLabel: '',
      region: '',
      suffix: '',
      ok: false,
    };
  }

  const instanceLabel = match[1];
  const projectLabel = match[2];
  const region = match[3];
  const suffix = match[4] + '.goog';

  if (region === 'global') {
    return {
      instanceLabel: '',
      projectLabel: '',
      region: '',
      suffix: '',
      ok: false,
    };
  }

  return {instanceLabel, projectLabel, region, suffix, ok: true};
}

export function isSameInstance(
  a: InstanceConnectionInfo,
  b: InstanceConnectionInfo
): boolean {
  return (
    a.instanceId === b.instanceId &&
    a.regionId === b.regionId &&
    a.projectId === b.projectId &&
    a.domainName === b.domainName
  );
}

export async function resolveInstanceName(
  instanceConnectionName?: string,
  domainName?: string,
  fetcher?: DNSFetcher
): Promise<InstanceConnectionInfo> {
  let resolvedDomain = domainName;
  if (
    !resolvedDomain &&
    instanceConnectionName &&
    isValidDomainName(instanceConnectionName)
  ) {
    resolvedDomain = instanceConnectionName;
  }

  if (!instanceConnectionName && !resolvedDomain) {
    throw new CloudSQLConnectorError({
      message:
        'Missing instance connection name, expected: "PROJECT:REGION:INSTANCE" or a valid domain name.',
      code: 'ENOCONNECTIONNAME',
    });
  } else if (
    instanceConnectionName &&
    isInstanceConnectionName(instanceConnectionName)
  ) {
    return parseInstanceConnectionName(instanceConnectionName);
  } else if (resolvedDomain && isValidDomainName(resolvedDomain)) {
    return await resolveDomainName(resolvedDomain, fetcher);
  } else {
    throw new CloudSQLConnectorError({
      message:
        'Malformed Instance connection name, expected an instance connection name in the form "PROJECT:REGION:INSTANCE" or a valid domain name',
      code: 'EBADCONNECTIONNAME',
    });
  }
}

// Anchored and restricted to valid GCP project/region/instance identifier
// characters (supporting legacy domain-scoped project IDs like
// "google.com:PROJECT") to prevent URL path/query/fragment injection from
// untrusted DNS TXT records.
const connectionNameRegex =
  /^(?<projectId>(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*:)?[a-zA-Z0-9_-]+):(?<regionId>[a-zA-Z0-9_-]+):(?<instanceId>[a-zA-Z0-9_-]+)$/;

// The domain name pattern in accordance with RFC 1035, RFC 1123 and RFC 2181.
// From Go Connector:
const domainNameRegex =
  /^(?:[_a-z0-9](?:[_a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)?$/;

export function isValidDomainName(name: string): boolean {
  const matches = String(name).match(domainNameRegex);
  return Boolean(matches);
}

export function isInstanceDNSName(name: string): boolean {
  const lower = name.toLowerCase();
  const match = lower.match(INSTANCE_DNS_NAME_PATTERN);
  if (!match) {
    return false;
  }
  const region = match[3];
  return region !== 'global';
}

export function isInstanceConnectionName(name: string): boolean {
  const matches = String(name).match(connectionNameRegex);
  return Boolean(matches);
}

export async function resolveDomainName(
  name: string,
  fetcher?: DNSFetcher
): Promise<InstanceConnectionInfo> {
  let current = name;

  for (let depth = 0; depth < 10; depth++) {
    const dnsInfo = parseInstanceDNSName(current);
    if (dnsInfo.ok) {
      if (!fetcher) {
        throw new CloudSQLConnectorError({
          message: 'DNS resolver SQL Admin API client is not initialized',
          code: 'EDNSRESOLVERNOTINITIALIZED',
        });
      }
      const resolvedName = await fetcher.resolveConnectSettings(
        dnsInfo.region,
        current
      );
      const info = parseInstanceConnectionName(resolvedName);
      info.domainName = name;
      return info;
    }

    // Check CNAME before TXT so a forged TXT record at a CNAME owner name
    // cannot preempt CNAME -> ResolveConnectSettings resolution.
    let cnameErr: Error | undefined;
    let cnameVal = '';
    try {
      cnameVal = await resolveCnameRecord(current);
    } catch (e) {
      cnameErr = e as Error;
    }

    if (!cnameErr) {
      if (cnameVal.endsWith('.')) {
        cnameVal = cnameVal.slice(0, -1);
      }
      cnameVal = cnameVal.toLowerCase();
      if (cnameVal === current.replace(/\.$/, '').toLowerCase()) {
        throw new CloudSQLConnectorError({
          message: `No DNS record found for ${name}, lookup of ${current}. Lookup CNAME error: CNAME record loop detected or record not found`,
          code: 'EDOMAINNAMELOOKUPFAILED',
        });
      }
      if (!isValidDomainName(cnameVal)) {
        throw new CloudSQLConnectorError({
          message: `No DNS record found for ${name}, lookup of ${current}. Lookup CNAME error: Invalid format for CNAME record: ${cnameVal}`,
          code: 'EDOMAINNAMELOOKUPFAILED',
        });
      }
      current = cnameVal;
      continue;
    }

    const code = (cnameErr as NodeJS.ErrnoException).code;
    if (code !== 'ENODATA' && code !== 'ENOTFOUND') {
      throw new CloudSQLConnectorError({
        message: `No DNS record found for ${name}, lookup of ${current}. Lookup CNAME error: ${cnameErr.message}`,
        code: 'EDOMAINNAMELOOKUPFAILED',
        errors: [cnameErr],
      });
    }

    let records: string[];
    try {
      records = await resolveTxtRecord(current);
    } catch (e) {
      const txtErr = e as Error;
      throw new CloudSQLConnectorError({
        message: `No DNS record found for ${name}, lookup of ${current}. Lookup TXT error: ${txtErr.message} Lookup CNAME error: ${cnameErr.message}`,
        code: 'EDOMAINNAMELOOKUPFAILED',
        errors: [txtErr, cnameErr],
      });
    }

    // Collect distinct valid Cloud SQL instance connection names from TXT
    // records and fail closed if more than one distinct instance is advertised.
    // Non-ICN TXT records (such as SPF or domain verification records) are ignored.
    const validByKey = new Map<string, InstanceConnectionInfo>();
    for (const record of records) {
      if (isInstanceConnectionName(record)) {
        const info = parseInstanceConnectionName(record);
        const key = `${info.projectId}:${info.regionId}:${info.instanceId}`;
        if (!validByKey.has(key)) {
          info.domainName = name;
          validByKey.set(key, info);
        }
      }
    }

    if (validByKey.size === 1) {
      return validByKey.values().next().value!;
    }

    if (validByKey.size > 1) {
      throw new CloudSQLConnectorError({
        message: `Multiple valid Cloud SQL instance connection names found in TXT records for ${current}`,
        code: 'EDOMAINNAMELOOKUPFAILED',
      });
    }

    const txtErr = new CloudSQLConnectorError({
      message: `No valid TXT records found for ${current}`,
      code: 'ENOPPSCVALIDTXT',
    });
    throw new CloudSQLConnectorError({
      message: `No DNS record found for ${name}, lookup of ${current}. Lookup TXT error: ${txtErr.message} Lookup CNAME error: ${cnameErr.message}`,
      code: 'EDOMAINNAMELOOKUPFAILED',
      errors: [txtErr, cnameErr],
    });
  }

  throw new CloudSQLConnectorError({
    message: `CNAME lookup limit exceeded (max 10) for ${name}`,
    code: 'ECNAMELOOPLIMITEXCEEDED',
  });
}

export function parseInstanceConnectionName(
  instanceConnectionName: string | undefined
): InstanceConnectionInfo {
  if (!instanceConnectionName) {
    throw new CloudSQLConnectorError({
      message:
        'Missing instance connection name, expected: "PROJECT:REGION:INSTANCE"',
      code: 'ENOCONNECTIONNAME',
    });
  }

  const matches = String(instanceConnectionName).match(connectionNameRegex);
  if (!matches || !matches.groups) {
    throw new CloudSQLConnectorError({
      message:
        'Malformed instance connection name provided: expected format ' +
        `of "PROJECT:REGION:INSTANCE", got ${instanceConnectionName}`,
      code: 'EBADCONNECTIONNAME',
    });
  }

  return {
    projectId: matches.groups.projectId,
    regionId: matches.groups.regionId,
    instanceId: matches.groups.instanceId,
    domainName: undefined,
  };
}
