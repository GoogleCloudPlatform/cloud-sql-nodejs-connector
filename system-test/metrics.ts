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
import {MetricServiceClient} from '@google-cloud/monitoring';
import pg from 'pg';
import t from 'tap';
import {Connector, IpAddressTypes} from '../src/index';

const {Pool} = pg;

const EXPECTED_METRICS = [
  'cloudsql.googleapis.com/client/connector/open_connection_count',
  'cloudsql.googleapis.com/client/connector/connect_latencies',
  'cloudsql.googleapis.com/client/connector/open_connections',
  'cloudsql.googleapis.com/client/connector/closed_connection_count',
  'cloudsql.googleapis.com/client/connector/connection_durations',
];

t.test(
  'exports built-in client metrics to Cloud Monitoring on closeAsync',
  {skip: !process.env.POSTGRES_CONNECTION_NAME},
  async t => {
    const icn = process.env.POSTGRES_CONNECTION_NAME!;
    const [project, , instance] = icn.split(':');
    const appName = `nodejs-metrics-e2e-${randomUUID().slice(0, 8)}`;

    const connector = new Connector({
      enableBuiltInMetrics: true,
      applicationName: appName,
    });
    let pool: pg.Pool | undefined;
    try {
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
    } finally {
      try {
        await pool?.end();
      } finally {
        await connector.closeAsync();
      }
    }

    const client = new MetricServiceClient();
    const nowSec = Math.floor(Date.now() / 1000);
    const remaining = new Set(EXPECTED_METRICS);
    try {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && remaining.size > 0) {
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
              startTime: {seconds: nowSec - 300},
              endTime: {seconds: nowSec + 60},
            },
          });
          if (series.length > 0) {
            remaining.delete(metricType);
          }
        }
        if (remaining.size > 0) {
          await new Promise(resolve => setTimeout(resolve, 5000));
        }
      }
    } finally {
      await client.close();
    }
    t.same(
      [...remaining],
      [],
      `expected all 5 Cloud Monitoring metrics for ${appName}`
    );
  }
);
