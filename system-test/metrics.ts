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
import {MetricServiceClient, protos} from '@google-cloud/monitoring';
import {Connector, IpAddressTypes} from '@google-cloud/cloud-sql-connector';
import pg from 'pg';
import t from 'tap';

const {Pool} = pg;

const OPEN_CONNECTION_COUNT =
  'cloudsql.googleapis.com/client/connector/open_connection_count';
const CONNECT_LATENCIES =
  'cloudsql.googleapis.com/client/connector/connect_latencies';
const OPEN_CONNECTIONS =
  'cloudsql.googleapis.com/client/connector/open_connections';
const CLOSED_CONNECTION_COUNT =
  'cloudsql.googleapis.com/client/connector/closed_connection_count';
const CONNECTION_DURATIONS =
  'cloudsql.googleapis.com/client/connector/connection_durations';

const EXPECTED_METRICS = [
  OPEN_CONNECTION_COUNT,
  CONNECT_LATENCIES,
  OPEN_CONNECTIONS,
  CLOSED_CONNECTION_COUNT,
  CONNECTION_DURATIONS,
];

t.test(
  'exports built-in client metrics to Cloud Monitoring',
  {skip: !process.env.POSTGRES_CONNECTION_NAME},
  async t => {
    const icn = process.env.POSTGRES_CONNECTION_NAME!;
    const [project, , instance] = icn.split(':');
    const quotaProject = process.env.QUOTA_PROJECT || project;
    const appName = `nodejs-metrics-e2e-${randomUUID().slice(0, 8)}`;

    const prevQuotaProject = process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
    process.env.GOOGLE_CLOUD_QUOTA_PROJECT = quotaProject;

    let connector: Connector | undefined;
    let pool: pg.Pool | undefined;
    let client: MetricServiceClient | undefined;
    const observed = new Map<
      string,
      protos.google.monitoring.v3.ITimeSeries[]
    >();
    const remaining = new Set(EXPECTED_METRICS);

    try {
      connector = new Connector({
        enableBuiltInMetrics: true,
        applicationName: appName,
      });
      const clientOpts = await connector.getOptions({
        instanceConnectionName: icn,
        ipType: IpAddressTypes.PUBLIC,
      });
      pool = new Pool({
        ...clientOpts,
        user: process.env.POSTGRES_USER,
        password: process.env.POSTGRES_PASS,
        database: process.env.POSTGRES_DB,
        max: 1,
      });
      await pool.query('SELECT 1');
      await pool.end();
      pool = undefined;
      await connector.closeAsync();
      connector = undefined;

      client = new MetricServiceClient();
      const startTimeSec = Math.floor(Date.now() / 1000) - 300;
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && remaining.size > 0) {
        const endTimeSec = Math.floor(Date.now() / 1000) + 60;
        for (const metricType of [...remaining]) {
          const filter =
            `metric.type = "${metricType}" ` +
            'AND resource.type = "cloudsql.googleapis.com/InstanceClient" ' +
            `AND resource.labels.resource_id = "${project}:${instance}" ` +
            `AND resource.labels.application_name = "${appName}"`;
          const [series] = await client.listTimeSeries({
            name: `projects/${project}`,
            filter,
            interval: {
              startTime: {seconds: startTimeSec},
              endTime: {seconds: endTimeSec},
            },
          });
          if (series.length > 0) {
            observed.set(metricType, series);
            remaining.delete(metricType);
          }
        }
        if (remaining.size > 0) {
          await new Promise(resolve => setTimeout(resolve, 5000));
        }
      }
    } finally {
      try {
        await pool?.end();
      } finally {
        try {
          await connector?.closeAsync();
        } finally {
          try {
            await client?.close();
          } finally {
            if (prevQuotaProject === undefined) {
              delete process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
            } else {
              process.env.GOOGLE_CLOUD_QUOTA_PROJECT = prevQuotaProject;
            }
          }
        }
      }
    }

    t.same(
      [...remaining],
      [],
      `expected all 5 Cloud Monitoring metrics for ${appName}`
    );
    for (const metricType of EXPECTED_METRICS) {
      const seriesList = observed.get(metricType) ?? [];
      t.ok(seriesList.length > 0, `observed ${metricType}`);
      for (const ts of seriesList) {
        t.equal(
          ts.resource?.labels?.connector_type,
          'nodejs',
          `${metricType}: connector_type`
        );
        t.equal(
          ts.resource?.labels?.database_engine_type,
          'postgresql',
          `${metricType}: database_engine_type`
        );
      }
    }

    const openCountSeries = observed.get(OPEN_CONNECTION_COUNT) ?? [];
    t.ok(
      openCountSeries.some(ts => ts.metric?.labels?.status === 'success'),
      'open_connection_count has status="success"'
    );

    const openGaugeSeries = observed.get(OPEN_CONNECTIONS) ?? [];
    t.ok(
      openGaugeSeries.some(
        ts => Number(ts.points?.[0]?.value?.int64Value) === 0
      ),
      'open_connections drained to 0'
    );
  }
);
