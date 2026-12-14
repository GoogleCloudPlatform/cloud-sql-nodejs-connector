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
import t from 'tap';
import {
  formatCnFallbackWarning,
  getSocket,
  validateCertificate,
} from '../src/socket';
import {CA_CERT, CLIENT_CERT, CLIENT_KEY} from './fixtures/certs';
import {setupTLSServer} from './fixtures/setup-tls-server';
import {parseInstanceConnectionName} from '../src/parse-instance-connection-name';

t.test('getSocket', async t => {
  // the mock tls server for this test will use a custom port in order
  // to avoid conflicting ports with the integration tests
  await setupTLSServer(t, 3001);

  await new Promise((res, rej): void => {
    const socket = getSocket({
      instanceInfo: {
        projectId: 'my-project',
        regionId: 'region-id',
        instanceId: 'my-instance',
      },
      ephemeralCert: {
        cert: CLIENT_CERT,
        expirationTime: '2033-01-06T10:00:00.232Z',
      },
      host: '127.0.0.1',
      port: 3001, // using port 3001 here to avoid EADDRINUSE errors
      privateKey: CLIENT_KEY,
      serverCaCert: {
        cert: CA_CERT,
        expirationTime: '2033-01-06T10:00:00.232Z',
      },
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      dnsName: 'abcde.12345.us-central1.sql.goog',
    });

    socket.on('secureConnect', () => {
      t.ok(socket.authorized, 'socket connected');
      t.same(
        socket.connect(1234), // bogus port to avoid any connection
        socket,
        'socket.connect should be noop returning its own value'
      );
      socket.end();
      res(null);
    });
    socket.on('error', err => {
      rej(err);
    });
  });
});

t.test('validateCertificate no cert', async t => {
  t.match(
    validateCertificate({
      instanceInfo: {
        projectId: 'my-project',
        regionId: 'region-id',
        instanceId: 'my-instance',
      },
      instanceDnsName: '',
      serverName: 'abcde.12345.us-central1.sql.goog',
    })('hostname', {} as tls.PeerCertificate),
    {
      code: 'ENOSQLADMINVERIFYCERT',
    },
    'should return a missing cert to verify error'
  );
});

t.test('validateCertificate mismatch', async t => {
  const cert = {
    subject: {
      CN: 'other-project:other-instance',
    },
  } as tls.PeerCertificate;
  t.match(
    validateCertificate({
      instanceInfo: {
        projectId: 'my-project',
        regionId: 'region-id',
        instanceId: 'my-instance',
      },
      instanceDnsName: '',
      serverName: 'abcde.12345.us-central1.sql.goog',
    })('hostname', cert),
    {
      code: 'EBADSQLADMINVERIFYCERT',
    },
    'should return a missing cert to verify error'
  );
});

t.test('validateCertificate mismatch CAS CA', async t => {
  const cert = {
    subjectaltname: 'DNS:abcde.12345.us-central1.sql.goog',
  } as tls.PeerCertificate;
  t.match(
    validateCertificate({
      instanceInfo: {
        projectId: 'my-project',
        regionId: 'region-id',
        instanceId: 'my-instance',
      },
      instanceDnsName: 'bad.dns.us-central1.sql.goog',
      serverName: 'bad.dns.us-central1.sql.goog',
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
    })('hostname', cert),
    {
      message:
        "Hostname/IP does not match certificate's altnames: Host: bad.dns.us-central1.sql.goog. is not in the cert's altnames: DNS:abcde.12345.us-central1.sql.goog",
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    },
    'should return an invalid altname error'
  );
});

t.test('validateCertificate valid CAS CA', async t => {
  const cert = {
    subjectaltname: 'DNS:abcde.12345.us-central1.sql.goog',
  } as tls.PeerCertificate;
  t.match(
    validateCertificate({
      instanceInfo: {
        projectId: 'my-project',
        regionId: 'region-id',
        instanceId: 'my-instance',
      },
      instanceDnsName: 'abcde.12345.us-central1.sql.goog',
      serverName: 'abcde.12345.us-central1.sql.goog',
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
    })('hostname', cert),
    undefined,
    'DNS name matches SAN in cert'
  );
});

t.test('validateCertificate cases', async t => {
  const tcs = [
    {
      desc: 'cn match',
      icn: 'myProject:myRegion:myInstance',
      cn: 'myProject:myInstance',
      valid: true,
    },
    {
      desc: 'cn no match',
      icn: 'myProject:myRegion:badInstance',
      cn: 'myProject:myInstance',
      valid: false,
    },
    {
      desc: 'cn empty',
      icn: 'myProject:myRegion:myInstance',
      san: 'db.example.com',
      valid: false,
    },
    {
      desc: 'san match',
      serverName: 'db.example.com',
      icn: 'myProject:myRegion:myInstance',
      san: 'db.example.com',
      valid: true,
    },
    {
      desc: 'san no match',
      serverName: 'bad.example.com',
      icn: 'myProject:myRegion:myInstance',
      san: 'db.example.com',
      valid: false,
    },
    {
      desc: 'san empty match',
      serverName: 'empty.example.com',
      icn: 'myProject:myRegion:myInstance',
      cn: '',
      valid: false,
    },
    {
      desc: 'san match with cn present',
      serverName: 'db.example.com',
      icn: 'myProject:myRegion:myInstance',
      san: 'db.example.com',
      cn: 'myProject:myInstance',
      valid: true,
    },
    {
      desc: 'san no match fallback to cn',
      serverName: 'db.example.com',
      icn: 'myProject:myRegion:myInstance',
      san: 'other.example.com',
      cn: 'myProject:myInstance',
      valid: true,
    },
    {
      desc: 'san empty match fallback to cn',
      serverName: 'db.example.com',
      icn: 'myProject:myRegion:myInstance',
      cn: 'myProject:myInstance',
      valid: true,
    },
    {
      desc: 'san no match fallback to cn and fail',
      serverName: 'db.example.com',
      icn: 'myProject:myRegion:badInstance',
      san: 'other.example.com',
      cn: 'myProject:myInstance',
      valid: false,
    },
  ];

  await Promise.all(
    tcs.map(tc =>
      t.test(tc.desc + ' cas', async t => {
        runCertificateNameTest(t, tc);
      })
    )
  );
});

function runCertificateNameTest(t, tc) {
  const cert = {
    subject: {CN: tc.cn},
    subjectaltname: tc.san ? 'DNS:' + tc.san : undefined,
  } as tls.PeerCertificate;

  const instanceInfo = parseInstanceConnectionName(tc.icn);

  const err = validateCertificate({
    instanceInfo,
    instanceDnsName: tc.serverName || '',
    serverName: tc.serverName || '',
  })(tc.serverName, cert);

  if (tc.valid) {
    t.match(err, undefined, 'want no error');
  } else {
    if (!err) {
      t.fail('want error, got no error');
    }
  }
}

t.test('validateCertificate domainName metadata authorization', async t => {
  const tcs = [
    {
      desc: 'authorized domainName in instanceDnsNames succeeds (GOOGLE_MANAGED_CAS_CA)',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsNames: ['abcde.12345.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      san: 'abcde.12345.us-central1.sql.goog.',
      valid: true,
    },
    {
      desc: 'authorized domainName with trailing dot and different case succeeds',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'WRITE.12345.US-CENTRAL1.SQL-PSC.GOOG.',
      instanceDnsName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsNames: [
        'abcde.12345.us-central1.sql.goog',
        'write.12345.us-central1.sql-psc.goog',
      ],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      san: 'write.12345.us-central1.sql-psc.goog.',
      valid: true,
    },
    {
      desc: 'authorized custom SAN domainName succeeds when instanceDnsName is empty (CUSTOMER_MANAGED_CAS_CA)',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'db.example-customer.com',
      instanceDnsName: '',
      instanceDnsNames: ['db.example-customer.com'],
      serverCaMode: 'CUSTOMER_MANAGED_CAS_CA',
      san: 'db.example-customer.com',
      valid: true,
    },
    {
      desc: 'unauthorized domainName rejected on GOOGLE_MANAGED_CAS_CA even if peer cert SAN matches (shared CA attack)',
      icn: 'myProject:myRegion:victimInstance',
      domainName: 'attacker.12345.us-central1.sql.goog',
      instanceDnsName: 'victim.12345.us-central1.sql.goog',
      instanceDnsNames: ['victim.12345.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      san: 'attacker.12345.us-central1.sql.goog',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'unauthorized domainName rejected on CUSTOMER_MANAGED_CAS_CA even if peer cert SAN matches (shared BYOCA attack)',
      icn: 'myProject:myRegion:victimInstance',
      domainName: 'attacker.example-customer.com',
      instanceDnsName: 'victim.12345.us-central1.sql.goog',
      instanceDnsNames: [
        'victim.12345.us-central1.sql.goog',
        'victim.example-customer.com',
      ],
      serverCaMode: 'CUSTOMER_MANAGED_CAS_CA',
      san: 'attacker.example-customer.com',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'unauthorized domainName rejected on CAS even if cert has matching CN (fail closed)',
      icn: 'myProject:myRegion:victimInstance',
      domainName: 'unlisted.example-customer.com',
      instanceDnsName: 'victim.12345.us-central1.sql.goog',
      instanceDnsNames: ['victim.12345.us-central1.sql.goog'],
      serverCaMode: 'CUSTOMER_MANAGED_CAS_CA',
      san: 'unlisted.example-customer.com',
      cn: 'myProject:victimInstance',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'unauthorized domainName rejected on unknown future CAS mode',
      icn: 'myProject:myRegion:victimInstance',
      domainName: 'unlisted.example.com',
      instanceDnsName: 'victim.12345.us-central1.sql.goog',
      instanceDnsNames: ['victim.12345.us-central1.sql.goog'],
      serverCaMode: 'FUTURE_SHARED_CA_MODE',
      san: 'unlisted.example.com',
      cn: 'myProject:victimInstance',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'double-dot domainName rejected on CAS',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'abcde.12345.us-central1.sql.goog..',
      instanceDnsName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsNames: ['abcde.12345.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      san: 'abcde.12345.us-central1.sql.goog.',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'root dot domainName rejected on CAS',
      icn: 'myProject:myRegion:myInstance',
      domainName: '.',
      instanceDnsName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsNames: ['abcde.12345.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      san: 'abcde.12345.us-central1.sql.goog.',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'unauthorized domainName falls back to CN on GOOGLE_MANAGED_INTERNAL_CA when CN matches',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'custom-txt.example.com',
      instanceDnsName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsNames: ['abcde.12345.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      san: 'abcde.12345.us-central1.sql.goog',
      cn: 'myProject:myInstance',
      valid: true,
    },
    {
      desc: 'unauthorized domainName on GOOGLE_MANAGED_INTERNAL_CA ignores matching SAN if CN does not match',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'custom-txt.example.com',
      instanceDnsName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsNames: ['abcde.12345.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      san: 'custom-txt.example.com',
      cn: 'otherProject:otherInstance',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'unauthorized domainName falls back to CN on CA_MODE_UNSPECIFIED when CN matches',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'custom-txt.example.com',
      instanceDnsName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsNames: ['abcde.12345.us-central1.sql.goog'],
      serverCaMode: 'CA_MODE_UNSPECIFIED',
      san: 'abcde.12345.us-central1.sql.goog',
      cn: 'myProject:myInstance',
      valid: true,
    },
    {
      desc: 'authorized domainName falls back to instanceDnsName when instanceDnsNames omitted',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsNames: undefined,
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      san: 'abcde.12345.us-central1.sql.goog',
      valid: true,
    },
    // TODO: Temporary SQL Server Enterprise Plus globalPrimaryDnsName exception cases.
    {
      desc: 'SQL Server temporary exception allows globalPrimaryDnsName with matching project label under CAS',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsName: 'abcde.3dsahufqb8jg4.us-central1.sql-psa.goog',
      instanceDnsNames: ['abcde.3dsahufqb8jg4.us-central1.sql-psa.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      san: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog.',
      valid: true,
    },
    {
      desc: 'SQL Server temporary exception allows autopush globalPrimaryDnsName case-insensitively with trailing dot',
      icn: 'myProject:myRegion:myInstance',
      domainName:
        'PRIMARY.123456789.3DSAHUFQB8JG4.GLOBAL.SQL-PSA-AUTOPUSH.GOOG.',
      instanceDnsName: 'ABCDE.3DSAHUFQB8JG4.US-CENTRAL1.SQL-PSA-AUTOPUSH.GOOG.',
      instanceDnsNames: [
        'ABCDE.3DSAHUFQB8JG4.US-CENTRAL1.SQL-PSA-AUTOPUSH.GOOG.',
      ],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      san: 'primary.123456789.3dsahufqb8jg4.global.sql-psa-autopush.goog.',
      valid: true,
    },
    {
      desc: 'SQL Server temporary exception matches project label from instanceDnsName when instanceDnsNames has only custom names',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsName: 'abcde.3dsahufqb8jg4.us-central1.sql.goog',
      instanceDnsNames: ['db.example.com'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      san: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog.',
      valid: true,
    },
    {
      desc: 'SQL Server temporary exception rejects mismatched project label under CAS',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsName: 'abcde.otherproj9999.us-central1.sql-psa.goog',
      instanceDnsNames: ['abcde.otherproj9999.us-central1.sql-psa.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      san: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog.',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'SQL Server temporary exception rejects mismatched project label under GOOGLE_MANAGED_INTERNAL_CA',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsName: 'abcde.otherproj9999.us-central1.sql-psa.goog',
      instanceDnsNames: ['abcde.otherproj9999.us-central1.sql-psa.goog'],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      san: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog.',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'SQL Server temporary exception rejects empty instanceDnsNames under CAS',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsName: '',
      instanceDnsNames: [],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      san: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog.',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'SQL Server temporary exception allows empty instanceDnsNames under GOOGLE_MANAGED_INTERNAL_CA with matching SAN',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsName: '',
      instanceDnsNames: [],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      san: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog.',
      valid: true,
    },
    {
      desc: 'SQL Server temporary exception rejects global-only instanceDnsNames under CAS',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsName: 'abcde.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsNames: ['abcde.3dsahufqb8jg4.global.sql-psa.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      san: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog.',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'SQL Server temporary exception still rejects mismatched server cert SAN',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsName: 'abcde.3dsahufqb8jg4.us-central1.sql-psa.goog',
      instanceDnsNames: ['abcde.3dsahufqb8jg4.us-central1.sql-psa.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      san: 'primary.999999999.3dsahufqb8jg4.global.sql-psa.goog.',
      valid: false,
      expectedCode: 'ERR_TLS_CERT_ALTNAME_INVALID',
    },
    {
      desc: 'SQL Server custom domain not in metadata still rejected under CAS',
      icn: 'myProject:myRegion:victimInstance',
      domainName: 'db.example-customer.com',
      instanceDnsName: 'victim.12345.us-central1.sql.goog',
      instanceDnsNames: ['victim.12345.us-central1.sql.goog'],
      serverCaMode: 'CUSTOMER_MANAGED_CAS_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      san: 'db.example-customer.com',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'Postgres does not get SQL Server globalPrimaryDnsName exception',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsName: 'abcde.3dsahufqb8jg4.us-central1.sql-psa.goog',
      instanceDnsNames: ['abcde.3dsahufqb8jg4.us-central1.sql-psa.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      databaseVersion: 'POSTGRES_15',
      san: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog.',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'MySQL does not get SQL Server globalPrimaryDnsName exception',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsName: 'abcde.3dsahufqb8jg4.us-central1.sql-psa.goog',
      instanceDnsNames: ['abcde.3dsahufqb8jg4.us-central1.sql-psa.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      databaseVersion: 'MYSQL_8_0',
      san: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog.',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'SQL Server subdomain spoof of globalPrimaryDnsName rejected under CAS',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'evil.primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsName: 'abcde.3dsahufqb8jg4.us-central1.sql-psa.goog',
      instanceDnsNames: ['abcde.3dsahufqb8jg4.us-central1.sql-psa.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      san: 'evil.primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    // CNAME DNS poisoning defenses for Google-managed Cloud SQL domains.
    {
      desc: 'unauthorized Google-managed write endpoint rejected on GOOGLE_MANAGED_INTERNAL_CA despite matching CN (CNAME poisoning)',
      icn: 'attackerProject:myRegion:rogueInstance',
      domainName: 'write.victim-cluster.global.sql-psc.goog',
      instanceDnsName: 'rogue.99999.us-central1.sql.goog',
      instanceDnsNames: ['rogue.99999.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      san: 'rogue.99999.us-central1.sql.goog',
      cn: 'attackerProject:rogueInstance',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'unauthorized Google-managed regional DNS rejected on CA_MODE_UNSPECIFIED despite matching CN',
      icn: 'attackerProject:myRegion:rogueInstance',
      domainName: 'victim.12345.us-central1.sql-psa.goog.',
      instanceDnsName: 'rogue.99999.us-central1.sql.goog',
      instanceDnsNames: ['rogue.99999.us-central1.sql.goog'],
      serverCaMode: 'CA_MODE_UNSPECIFIED',
      san: 'rogue.99999.us-central1.sql.goog',
      cn: 'attackerProject:rogueInstance',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
    },
    {
      desc: 'authorized Google-managed PSA DNS on GOOGLE_MANAGED_INTERNAL_CA still falls back to CN when cert lacks SAN',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'abcde.12345.us-central1.sql-psa.goog',
      instanceDnsName: 'abcde.12345.us-central1.sql-psa.goog',
      instanceDnsNames: ['abcde.12345.us-central1.sql-psa.goog'],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      cn: 'myProject:myInstance',
      valid: true,
    },
    {
      desc: 'SQL Server temporary exception under GOOGLE_MANAGED_INTERNAL_CA rejects CN fallback when cert lacks SAN',
      icn: 'attackerProject:myRegion:rogueSqlServer',
      domainName: 'primary.123456789.3dsahufqb8jg4.global.sql-psa.goog',
      instanceDnsName: '',
      instanceDnsNames: [],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      cn: 'attackerProject:rogueSqlServer',
      valid: false,
      expectedCode: 'ERR_TLS_CERT_ALTNAME_INVALID',
    },
    {
      desc: 'authorized domainName skips CN fallback on SAN mismatch under GOOGLE_MANAGED_CAS_CA',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsNames: ['abcde.12345.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      san: 'other.12345.us-central1.sql.goog',
      cn: 'myProject:myInstance',
      valid: false,
      expectedCode: 'ERR_TLS_CERT_ALTNAME_INVALID',
    },
    {
      desc: 'authorized domainName skips CN fallback when SAN is missing under CUSTOMER_MANAGED_CAS_CA',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'db.example.com',
      instanceDnsName: '',
      instanceDnsNames: ['db.example.com'],
      serverCaMode: 'CUSTOMER_MANAGED_CAS_CA',
      cn: 'myProject:myInstance',
      valid: false,
      expectedCode: 'ERR_TLS_CERT_ALTNAME_INVALID',
    },
  ];

  await Promise.all(
    tcs.map(tc =>
      t.test(tc.desc, async t => {
        const cert = {
          subject: tc.cn ? {CN: tc.cn} : undefined,
          subjectaltname: tc.san ? 'DNS:' + tc.san : undefined,
        } as tls.PeerCertificate;

        const instanceInfo = parseInstanceConnectionName(tc.icn);
        instanceInfo.domainName = tc.domainName;

        const err = validateCertificate({
          instanceInfo,
          instanceDnsName: tc.instanceDnsName,
          serverName: tc.domainName,
          instanceDnsNames: tc.instanceDnsNames,
          serverCaMode: tc.serverCaMode,
          databaseVersion: tc.databaseVersion,
        })(tc.domainName, cert);

        if (tc.valid) {
          t.equal(err, undefined, 'want no error');
        } else {
          t.ok(err, 'want error');
          if (tc.expectedCode) {
            t.match(err, {code: tc.expectedCode});
          }
        }
      })
    )
  );
});

t.test('validateCertificate skips CN fallback for CAS on ICN path', async t => {
  const tcs = [
    {
      desc: 'rejects SAN mismatch without falling back to matching CN',
      instanceDnsName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsNames: ['abcde.12345.us-central1.sql.goog'],
      serverName: 'abcde.12345.us-central1.sql.goog',
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      san: 'other.12345.us-central1.sql.goog',
      cn: 'myProject:myInstance',
      expectedCode: 'ERR_TLS_CERT_ALTNAME_INVALID',
    },
    {
      desc: 'rejects missing SAN without falling back to matching CN',
      instanceDnsName: 'abcde.12345.us-central1.sql.goog',
      instanceDnsNames: ['abcde.12345.us-central1.sql.goog'],
      serverName: 'abcde.12345.us-central1.sql.goog',
      serverCaMode: 'CUSTOMER_MANAGED_CAS_CA',
      cn: 'myProject:myInstance',
      expectedCode: 'ERR_TLS_CERT_ALTNAME_INVALID',
    },
    {
      desc: 'rejects empty instanceDnsName and instanceDnsNames without CN fallback',
      instanceDnsName: '',
      instanceDnsNames: [] as string[],
      serverName: '',
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      cn: 'myProject:myInstance',
      expectedCode: 'EBADSQLADMINVERIFYCERT',
      expectedMessage:
        /Instance metadata has no DNS name for myProject:myRegion:myInstance/,
    },
    {
      desc: 'rejects empty expectedName after stripping trailing dot without CN fallback',
      instanceDnsName: '',
      instanceDnsNames: ['.'],
      serverName: '',
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      cn: 'myProject:myInstance',
      expectedCode: 'EBADSQLADMINVERIFYCERT',
      expectedMessage:
        /Instance metadata has no DNS name for myProject:myRegion:myInstance/,
    },
  ];

  for (const tc of tcs) {
    const cert = {
      subject: {CN: tc.cn},
      subjectaltname: tc.san ? 'DNS:' + tc.san : undefined,
    } as tls.PeerCertificate;
    const instanceInfo = parseInstanceConnectionName(
      'myProject:myRegion:myInstance'
    );
    const err = validateCertificate({
      instanceInfo,
      instanceDnsName: tc.instanceDnsName,
      serverName: tc.serverName,
      instanceDnsNames: tc.instanceDnsNames,
      serverCaMode: tc.serverCaMode,
    })(tc.serverName, cert);
    t.ok(err, tc.desc);
    t.match(err, {code: tc.expectedCode}, tc.desc);
    if (tc.expectedMessage) {
      t.match(err, {message: tc.expectedMessage}, tc.desc);
    }
  }
});

t.test('validateCertificate CN fallback warning', async t => {
  interface WarnTestCase {
    desc: string;
    icn: string;
    domainName?: string;
    instanceDnsName: string;
    instanceDnsNames?: string[];
    serverCaMode?: string;
    databaseVersion?: string;
    san?: string;
    cn?: string;
    valid: boolean;
    expectedCode?: string;
    wantWarn: boolean;
  }

  const tcs: WarnTestCase[] = [
    {
      desc: 'warns on unauthorized custom TXT fallback for GOOGLE_MANAGED_INTERNAL_CA',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'custom.example.com',
      instanceDnsName: 'inst.us-central1.sql.goog',
      instanceDnsNames: ['inst.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      cn: 'myProject:myInstance',
      valid: true,
      wantWarn: true,
    },
    {
      desc: 'warns on authorized domain missing cert SAN fallback',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'inst.us-central1.sql-psa.goog',
      instanceDnsName: 'inst.us-central1.sql-psa.goog',
      instanceDnsNames: ['inst.us-central1.sql-psa.goog'],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      cn: 'myProject:myInstance',
      valid: true,
      wantWarn: true,
    },
    {
      desc: 'does not warn when authorized domain matches SAN',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'custom.example.com',
      instanceDnsName: 'custom.example.com',
      instanceDnsNames: ['custom.example.com'],
      serverCaMode: 'CUSTOMER_MANAGED_CAS_CA',
      san: 'custom.example.com',
      cn: 'myProject:myInstance',
      valid: true,
      wantWarn: false,
    },
    {
      desc: 'does not warn for plain instance connection name CN fallback',
      icn: 'myProject:myRegion:myInstance',
      instanceDnsName: 'inst.us-central1.sql.goog',
      instanceDnsNames: ['inst.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      cn: 'myProject:myInstance',
      valid: true,
      wantWarn: false,
    },
    {
      desc: 'does not warn when unauthorized domain fails on CAS instance',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'custom.example.com',
      instanceDnsName: 'inst.us-central1.sql.goog',
      instanceDnsNames: ['inst.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
      san: 'custom.example.com',
      cn: 'myProject:myInstance',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
      wantWarn: false,
    },
    {
      desc: 'does not warn when unauthorized google-managed domain fails on legacy internal CA',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'write.victim.global.sql-psc.goog',
      instanceDnsName: 'inst.us-central1.sql.goog',
      instanceDnsNames: ['inst.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      cn: 'myProject:myInstance',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
      wantWarn: false,
    },
    {
      desc: 'does not warn when temporary SQL Server exception fails missing SAN',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'primary.grp.proj.global.sql-psa.goog',
      instanceDnsName: '',
      instanceDnsNames: [],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      databaseVersion: 'SQLSERVER_2022_ENTERPRISE',
      cn: 'myProject:myInstance',
      valid: false,
      expectedCode: 'ERR_TLS_CERT_ALTNAME_INVALID',
      wantWarn: false,
    },
    {
      desc: 'does not warn when CN check fails on unauthorized custom domain',
      icn: 'myProject:myRegion:myInstance',
      domainName: 'custom.example.com',
      instanceDnsName: 'inst.us-central1.sql.goog',
      instanceDnsNames: ['inst.us-central1.sql.goog'],
      serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA',
      cn: 'otherProject:otherInstance',
      valid: false,
      expectedCode: 'EBADSQLADMINVERIFYCERT',
      wantWarn: false,
    },
  ];

  await Promise.all(
    tcs.map(tc =>
      t.test(tc.desc, async t => {
        const cert = {
          subject: tc.cn ? {CN: tc.cn} : undefined,
          subjectaltname: tc.san ? 'DNS:' + tc.san : undefined,
        } as tls.PeerCertificate;

        const instanceInfo = parseInstanceConnectionName(tc.icn);
        if (tc.domainName) {
          instanceInfo.domainName = tc.domainName;
        }

        const warnings: Array<{domain: string; icn: string}> = [];
        const err = validateCertificate({
          instanceInfo,
          instanceDnsName: tc.instanceDnsName,
          serverName: tc.domainName || tc.instanceDnsName,
          instanceDnsNames: tc.instanceDnsNames,
          serverCaMode: tc.serverCaMode,
          databaseVersion: tc.databaseVersion,
          onCnFallback: (domain, icn) => warnings.push({domain, icn}),
        })(tc.domainName || tc.instanceDnsName, cert);

        if (tc.valid) {
          t.equal(err, undefined, 'want no error');
        } else {
          t.ok(err, 'want error');
          t.match(err, {code: tc.expectedCode});
        }

        if (tc.wantWarn) {
          t.equal(warnings.length, 1, 'want 1 warning');
          t.equal(warnings[0].domain, tc.domainName);
          t.equal(warnings[0].icn, tc.icn);
          const formatted = formatCnFallbackWarning(
            warnings[0].domain,
            warnings[0].icn
          );
          t.match(formatted, /Insecure DNS configuration/);
          t.match(formatted, /CUSTOMER_MANAGED_CAS_CA/);
        } else {
          t.equal(warnings.length, 0, 'want no warning');
        }
      })
    )
  );
});
