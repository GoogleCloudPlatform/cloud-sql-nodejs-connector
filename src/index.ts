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

import {
  Connector,
  ConnectorOptions,
  ConnectionOptions,
  DriverOptions,
  UnixSocketOptions,
  SqlDataState,
  cooldownBackoff,
} from './connector';
import {IpAddressTypes} from './ip-addresses';
import {AuthTypes} from './auth-types';
import {ComputePlatform, parseComputePlatform} from './telemetry';

export {
  Connector,
  cooldownBackoff,
  type ConnectorOptions,
  type ConnectionOptions,
  type DriverOptions,
  type UnixSocketOptions,
  type SqlDataState,
};
export {IpAddressTypes};
export {AuthTypes};
export {ComputePlatform, parseComputePlatform};
export {GoogleAuth, AuthClient} from 'google-auth-library';
