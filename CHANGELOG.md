# Changelog

## [1.13.2](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.13.1...v1.13.2) (2026-12-15)


### Bug Fixes

* authenticate connections to the local SQL Data listener ([#667](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/667)) ([094f541](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/094f5410623e9105a3a5d714b57b7663923d7d4b))
* clarify empty response error messages in SQLAdminFetcher ([#675](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/675)) ([391092d](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/391092d13f681c6fcc9a67eec3e21543bed88371))
* don't crash on close() after a failed getOptions() ([#676](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/676)) ([d69a0b8](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/d69a0b84b2f08af9f9513f6cdc7835d5a0ec5add))
* handle failed background refresh after close ([#669](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/669)) ([47d577b](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/47d577ba9c68009e790f619ac903f4ed801c0af7))
* Improve DNS resolution handling ([#681](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/681)) ([11ddf06](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/11ddf0610e8fc629f526ade4a16d5c1f09639a92))
* replace cached instance on DNS failover so pools reconnect ([#684](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/684)) ([5cc7e79](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/5cc7e79f9fda9dcbeee48eb3a11a86396cd68e54))
* update dependencies to latest ([#650](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/650)) ([6234607](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/623460791fbb16b77e7b9918fbb6dc68be384b84))
* update dependencies to latest ([#652](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/652)) ([db8ef76](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/db8ef76a34014bbfd5cef9485f93ebaf95d5f0b6))
* update dependencies to latest ([#654](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/654)) ([16ddeed](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/16ddeed393c404689efea72012e36c00f27c7a17))
* update dependencies to latest ([#655](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/655)) ([761a4d7](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/761a4d7bf71565af0b492e4c26f277aff030abd0))
* update dependencies to latest ([#660](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/660)) ([9f79ea0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/9f79ea0f7b7be78a0b174e083e1bb5d054cf5a5d))
* update dependencies to latest ([#661](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/661)) ([11184e5](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/11184e596dc598cf9d67e382fdcb276ec7347197))
* update dependencies to latest ([#663](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/663)) ([9f23a78](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/9f23a78705d3b75aff6cbf8154ca07740208b639))
* update dependencies to latest ([#664](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/664)) ([59f1125](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/59f11255e20be2633555d402cce7d70cdb45f6b3))
* update dependencies to latest ([#665](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/665)) ([bd8aa2e](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/bd8aa2ec1f6ed649cbd358963cbaedf6d6d2aa5c))
* update dependencies to latest ([#670](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/670)) ([33fcc7f](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/33fcc7fc998a5e8439e9d12862effcd324dde5dd))
* update dependencies to latest ([#671](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/671)) ([ecece12](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/ecece12d8276eb8a12a4e352d20cede8b5e94fcc))
* update dependencies to latest ([#672](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/672)) ([0da8448](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/0da84483888608064e992714083bc7b7dabe9719))
* update dependencies to latest ([#673](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/673)) ([36c876f](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/36c876f52528fd58fa81bf6dfee8affd0f3723d3))
* update dependencies to latest ([#682](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/682)) ([0404c72](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/0404c72fb24146c9d626ba173c45b1361b45209b))
* use the configured universe domain for SQL Data and DNS resolution ([#666](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/666)) ([d3f70d3](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/d3f70d3722c35113d7bb725539aeb032e2924d0d))

## [1.13.1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.13.0...v1.13.1) (2026-11-23)


### Bug Fixes

* update dependencies to latest ([#646](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/646)) ([da66b14](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/da66b14a2cda0968504dc953193cfbebcfbe0518))

## [1.13.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.12.1...v1.13.0) (2026-11-11)


### Bug Fixes

* send PostgreSQL v3 StartupMessage in proactive IAM refresh probe for MCP ([#631](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/631)) ([1c28f0e](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/1c28f0e291f9490b92333ed7ce27e653c2f300de))
* update dependencies and GitHub Actions to latest ([#638](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/638)) ([9a6b347](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/9a6b347d63f1232b39c588aba5ae6200e962e701))
* update dependencies to latest ([#636](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/636)) ([1295212](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/12952124f65b38438723476fd0e78f1fa4caec75))

## [1.12.1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.12.0...v1.12.1) (2026-10-08)


### Bug Fixes

* update deps to the latest ([#623](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/623)) ([05099dc](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/05099dc8e08209e6b167e2640bf468041b2a8872))

## [1.12.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.11.3...v1.12.0) (2026-09-02)


### Features

* Add PSC DNS and Global Write Endpoint support to NodeJS Connector ([#593](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/593)) ([dc28e53](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/dc28e53352baf1d282a6dad38d31c8bc831b5f02))
* Support Developer Edition connections ([#603](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/603)) ([ccc3182](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/ccc3182944fe9046dadb6103fbc72a8d193d8b0f))


### Bug Fixes

* Clean up sockets when closed in startLocalProxy and CloudSQLInstance ([#605](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/605)) ([0f6ef2a](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/0f6ef2ad13acc2a61fad63db47de649ed2abe99c))
* Optimize DNS resolution logic ([#602](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/602)) ([1ed4e98](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/1ed4e98b7477cc2d4b0072928c80ed9d4286d1e4))
* prioritize PSC auto-DNS names (.sql-psc.goog) and trim trailing dots ([#610](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/610)) ([45996fa](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/45996fa2ddd6d0a00e3f2cf92d7da1b74eec34dd))
* update deps to the latest ([#604](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/604)) ([f30f4fe](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/f30f4fe06febd0def24af66629e9173a19522685))
* update deps to the latest ([#611](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/611)) ([e14a42d](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/e14a42d2c3d3b1beca881992bbc75e0cdff87413))

## [1.11.3](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.11.2...v1.11.3) (2026-07-22)


### Bug Fixes

* update nodejs dependencies ([#590](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/590)) ([f79c4eb](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/f79c4ebb436d83540c26db32b8907bbadba530e2))

## [1.11.2](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.11.1...v1.11.2) (2026-06-26)


### Bug Fixes

* bump dependencies to latest ([#587](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/587)) ([df3fe4d](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/df3fe4d6ac80be6ce9bc16b2fe6e3b47bc9645a5))

## [1.11.1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.11.0...v1.11.1) (2026-06-02)


### Bug Fixes

* revert the bad fix from PR 566 ([#581](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/581)) ([1fa9270](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/1fa927070bd93da56f6a923b5497888b5ff0693c))

## [1.11.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.10.0...v1.11.0) (2026-05-21)


### Features

* Change minimum version to nodejs 24, which is the oldest active version ([#565](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/565)) ([bcb0947](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/bcb0947201c2bef702cb28f3c7f0a79f85ea0c1f))


### Bug Fixes

* connector close leaks for in-flight queries ([#566](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/566)) ([55e3f5d](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/55e3f5d15b1b982b4dce174e0a5da3150b0e4cbe))
* Update dependencies to latest as of 2026-05-21 ([#574](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/574)) ([37fe201](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/37fe201f7b0590af15a2257a4a48901193040212))

## [1.10.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.9.2...v1.10.0) (2026-04-17)


### Features

* re-export auth types and ConnectorOptions (fixes [#555](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/555)) ([#556](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/556)) ([90b50d4](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/90b50d4ab3357d28d2580a99f5ae4fa0c42875d8))

## [1.9.2](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.9.1...v1.9.2) (2026-03-18)


### Bug Fixes

* bump dependencies to latest ([#550](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/550)) ([f6475e1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/f6475e162701bd2529908cb60c2dd67c63e73efc))

## [1.9.1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.9.0...v1.9.1) (2026-02-19)


### Bug Fixes

* update dependencies to latest ([#534](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/534)) ([dbb56d2](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/dbb56d2fcf76af4c47014b25c617840a51f07be5))

## [1.9.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.8.5...v1.9.0) (2026-01-15)


### Features

* Use configured DNS name to lookup instance IP address ([#514](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/514)) ([7655fd8](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/7655fd81d8b1fce1e1ac668b707cc4aba7776b37)), closes [#513](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/513)


### Bug Fixes

* bump dependencies to latest ([#524](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/524)) ([11825cf](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/11825cf2151f4bd6878c1b185dc11b2547cd38ca))

## [1.8.5](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.8.4...v1.8.5) (2025-12-09)


### Bug Fixes

* Update dependency versions. ([#509](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/509)) ([42d0063](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/42d00637e218bd39ed90e6d00ef779ea1bdbb8db))

## [1.8.4](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.8.3...v1.8.4) (2025-10-08)


### Bug Fixes

* Update dependencies to latest version ([#495](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/495)) ([350e6f0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/350e6f03088787fce511fa2bf6b686238ddfa99b))

## [1.8.3](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.8.2...v1.8.3) (2025-08-12)


### Bug Fixes

* bump dependencies to latest ([#481](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/481)) ([d594690](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/d5946902800a5c84c168cf7eab37613b49d33e53))

## [1.8.2](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.8.1...v1.8.2) (2025-07-14)


### Bug Fixes

* Update Google Auth and API deps to latest. ([#460](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/460)) ([1633502](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/1633502d96c1d7752ca8457c697aab99796c70bc))

## [1.8.1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.8.0...v1.8.1) (2025-05-22)


### Bug Fixes

* Update dependency versions. ([#453](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/453)) ([2557c03](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/2557c0381bb6e1d863ea34cc2d31bdf4b4feeb34))

## [1.8.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.7.1...v1.8.0) (2025-04-28)


### Features

* Update TLS validation to use both SAN and CN fields. ([#446](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/446)) ([d492f7c](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/d492f7c4d77aa3ba9add993ae7843258d5a0758e))

## [1.7.1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.7.0...v1.7.1) (2025-04-16)


### Bug Fixes

* Update dependency versions. ([#442](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/442)) ([1bef90e](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/1bef90eee76351bc5e158a6cca7f5f32848a7de7))

## [1.7.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.6.1...v1.7.0) (2025-03-21)


### Features

* Configure the connector using a DNS name. ([#422](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/422)) ([b94cc98](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/b94cc9851668d2ce7e24ade4143e03a5b844a549))
* Refresh the connector if the domain name is changed to point to a new instance. ([#427](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/427)) ([cb1716e](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/cb1716ea1ea29281fe1aabb54acbd990b276c238)), closes [#421](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/421)
* Use standard TLS hostname validation for instances with DNS names ([#428](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/428)) ([15d3bdc](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/15d3bdc1aace998e5cfb752f2865605f028a8abd))

## [1.6.1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.6.0...v1.6.1) (2025-02-19)


### Bug Fixes

* Bump dependencies to latest. ([#419](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/419)) ([3440cbe](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/3440cbe92e92fc8c1fc5b71a0365ba70ebd1e164))

## [1.6.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.5.0...v1.6.0) (2025-01-13)


### Features

* add support for custom user agent ([#410](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/410)) ([25f5ccd](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/25f5ccd9d4413b4baa13de3e9c060a1c92d5b63a))
* Support Private CA for server certificates. ([#408](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/408)) ([36f1304](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/36f1304334770f0adae56da4f6dba6c0d5362fdc))

## [1.5.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.4.0...v1.5.0) (2024-12-11)


### Features

* update minimum supported Node version to 18 ([#403](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/403)) ([19d99a7](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/19d99a71af311c6dd63965dff2fbe023efa6cc35))

## [1.4.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.3.4...v1.4.0) (2024-09-30)


### Features

* support Cloud SQL CAS-based instances ([#390](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/390)) ([5d2c02f](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/5d2c02fb564b029490598d17bca82eefda0f659f))


### Bug Fixes

* only add PSC ipType if PSC is enabled ([#388](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/388)) ([28905c9](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/28905c9e65de325973c48b55626cd8f37f55888c))

## [1.3.4](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.3.3...v1.3.4) (2024-08-02)


### Bug Fixes

* only retry 5xx Cloud SQL Admin API errors ([#375](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/375)) ([67bff82](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/67bff82f331a1fff1e22c759be6bfdcd33101f7e))

## [1.3.3](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.3.2...v1.3.3) (2024-07-09)


### Bug Fixes

* bump dependencies to latest versions ([#373](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/373)) ([ece7251](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/ece7251a7854217b236205a40d860a61f447f2d8))

## [1.3.2](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.3.1...v1.3.2) (2024-06-21)


### Bug Fixes

* allow multiple connections via `.startLocalProxy` socket ([#366](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/366)) ([cce7aad](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/cce7aad09cfcae601e40e57df9d89831b86f645b))

## [1.3.1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.3.0...v1.3.1) (2024-06-11)


### Bug Fixes

* bump dependencies to latest versions ([#358](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/358)) ([d3ab6a0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/d3ab6a0eb45cccba1177def40da58766bad7c4d4))

## [1.3.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.2.4...v1.3.0) (2024-04-30)


### Features

* add `universeDomain` option to Connector ([#331](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/331)) ([651634d](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/651634d7000ea34cc65bd651a2f4796ecbbb2579))
* add local Unix domain socket support ([#336](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/336)) ([72575ba](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/72575baeaa191f3fbce17b76002751b0e0bcce91))


### Bug Fixes

* enable IP type switching ([#338](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/338)) ([450f2f5](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/450f2f5c7733cd4dd5c6fa1be14a889e94bea2a2))

## [1.2.4](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.2.3...v1.2.4) (2024-03-12)


### Bug Fixes

* update dependencies to latest versions ([#314](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/314)) ([0f9d40b](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/0f9d40b5cde9e8b893d2ef5e88245f333a264c1a))

## [1.2.3](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.2.2...v1.2.3) (2024-02-13)


### Bug Fixes

* update dependencies to latest versions ([#300](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/300)) ([4b025f4](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/4b025f4d405092c45fedca115a20c5984b844c37))

## [1.2.2](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.2.1...v1.2.2) (2024-01-17)


### Miscellaneous Chores

* release 1.2.2 ([#288](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/288)) ([ea21251](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/ea212514f4696fa04c8abdce60f6c9c22862b679))

## [1.2.1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.2.0...v1.2.1) (2023-12-12)


### Bug Fixes

* **SQLAdminFetcher:** Use `loginAuth` for `auth` ([#275](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/275)) ([c403d0a](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/c403d0a3d83428ff4ce2864dcc8390d02b69cbda))

## [1.2.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.1.0...v1.2.0) (2023-11-15)


### Features

* Add support to an auth config ([#238](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/238)) ([e1a50a5](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/e1a50a5e3847aeefdeeedf8af4e5e1a5c36fc809))


### Bug Fixes

* cloud-sql-instance promise chaining ([#245](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/245)) ([5fde5b3](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/5fde5b303e2b6cdd99d1c8653fbcd98853f88fba))

## [1.1.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v1.0.0...v1.1.0) (2023-10-10)


### Features

* support custom SQL Admin API endpoint ([#210](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/210)) ([290d741](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/290d741b00545bb801431d8711b1de4285da17d0))

## [1.0.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v0.5.1...v1.0.0) (2023-09-27)


### Features

* add force refresh on connection errors ([#195](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/195)) ([993d5d8](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/993d5d893454d2768d138a3edca714f4468a443d))


### Bug Fixes

* add .js ext. for mjs imports in .d.ts files ([#215](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/215)) ([a998db6](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/a998db6c740e72591738a86a27deae4f4c20af09))
* https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/134 ([8988b45](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/8988b45e2652c51700cf87435362836c15131125))
* https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/146 ([8988b45](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/8988b45e2652c51700cf87435362836c15131125))
* retry failed google-auth-library requests ([#181](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/181)) ([8988b45](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/8988b45e2652c51700cf87435362836c15131125))
* silent refresh errors on active connection ([#219](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/219)) ([41a8e79](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/41a8e799915f815d73f0b75e488c149301ed2431))


### Miscellaneous Chores

* set release version to v1.0.0 ([#221](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/221)) ([c24482c](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/c24482c1d09bd322afa267b7b220174acf0ffdd7))

## [0.5.1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v0.5.0...v0.5.1) (2023-08-08)


### Bug Fixes

* release v0.5.1 ([#178](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/178)) ([151ff55](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/151ff553a162c85662659ebb1e9b2bafbea3ba65))

## [0.5.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v0.4.0...v0.5.0) (2023-07-11)


### Features

* add support to PSC ip type ([#150](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/150)) ([d3929cd](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/d3929cd2e8f6d62d7b2eeff5277d9f81f3a42eae))

## [0.4.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v0.3.0...v0.4.0) (2023-06-13)


### ⚠ BREAKING CHANGES

* remove returned ssl property

### Features

* add sqlserver support ([ab3dc67](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/ab3dc6768dfdf526df9b1b2bcb1307d1cfef34be))


### Bug Fixes

* auth type should be optional in typescript ([bed3424](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/bed3424e4c1b8cc185a74deedaa6f4a6531fc131))
* make ipType optional ([0f3f75e](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/0f3f75e13aeba53201044c4ebdf38e213ad1ac84))


### Code Refactoring

* remove returned ssl property ([c0c4572](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/c0c4572f8eedfad13f87d9e2841a1f951f96600a))


### Miscellaneous Chores

* release 0.4.0 ([#145](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/145)) ([9561694](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/9561694b7c1d20847e8d9b34803163e47bc33e66))

## [0.3.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v0.2.0...v0.3.0) (2023-05-09)


### ⚠ BREAKING CHANGES

* update `IpAdressesTypes` to `IpAddressTypes` ([#94](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/94))
* rename type to ipType ([#83](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/83))

### Features

* support automatic IAM authentication ([#78](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/78)) ([ad95065](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/ad95065b8260d81fcc7642adfcac4074e789a43e))


### Bug Fixes

* throw error when conflicting connection settings for same instance ([#84](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/84)) ([1c7b3d1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/1c7b3d120265323ae7d1cf3ad0e45fdc709a9889))
* user-agent version number ([511ccd8](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/511ccd8ea48d830977a1fdb4584e6e4d24640164))


### Code Refactoring

* rename type to ipType ([#83](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/83)) ([fcf66fa](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/fcf66fa41ae4fefcffc490b445dd9bb14c456be5))
* update `IpAdressesTypes` to `IpAddressTypes` ([#94](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/94)) ([e38d392](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/e38d392add7fb90f76cc25915d3591af9c705ba1))


### Miscellaneous Chores

* release 0.3.0 ([#109](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/109)) ([72ccb47](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/72ccb478d9bb613f1b12d6789b6b74ae6b3c333e))

## [0.2.0](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v0.1.3...v0.2.0) (2023-04-11)


### Features

* add mysql support ([9316804](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/93168049995520bc290368b0530fd768d052db38))


### Bug Fixes

* add default keep-alive delay ([c3eb3c9](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/c3eb3c96aa2452be5d64a125080d05308fd1a27f))

## [0.1.3](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v0.1.2...v0.1.3) (2023-03-22)


### Bug Fixes

* esm dist target ([8320dec](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/8320decd8ae4926f70527c4ff7933b4e0e3589f1))

## [0.1.2](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v0.1.1...v0.1.2) (2023-03-15)


### Bug Fixes

* publishing build system ([1819179](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/1819179195fb4a84a1ce878e092d8070c3defc3d))

## [0.1.1](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/compare/v0.1.0...v0.1.1) (2023-03-14)


### Bug Fixes

* **docs:** update install instruction ([#48](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/48)) ([ecaede2](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/ecaede2b6c041c2e0f006d73e27578c3586790fd))

## 0.1.0 (2023-03-14)


### Features

* add Connector.getOptions method ([7bb9456](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/7bb94564cc95d5e6a64b0006d53c66de752184c2))


### Bug Fixes

* **deps:** update dependency @googleapis/sqladmin to v7 ([a31beaf](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/a31beafa030f05cfd01c761ca71a4eadddf06975))


### Miscellaneous Chores

* release 0.1.0 ([#35](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/issues/35)) ([6fa46ac](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector/commit/6fa46ac014bbdc84fd09d8097aebbab76f08dbd7))
