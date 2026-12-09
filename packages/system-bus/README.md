# system-bus

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

## Worker Redis transport

Set `REDIS_PATH=/run/example/redis.sock` in the worker environment to use a Unix socket. The path must be
absolute and point to an existing socket. Unset `REDIS_HOST`, `REDIS_PORT`, and `REDIS_URL` when setting
`REDIS_PATH`; even an empty TCP setting conflicts. Invalid socket configuration refuses worker startup.
A connection failure never falls back to TCP. Worker callbacks that invoke `joelclaw notify`,
`joelclaw loop status`, or `joelclaw gateway diagnose` need a CLI build with the same socket support.

When `REDIS_PATH` is absent, clients keep their historical TCP settings. The shared worker
default is `REDIS_HOST` (or `localhost`), with the port from `REDIS_PORT`, then the port in `REDIS_URL`,
then `6379`. The remote Redis backup targets a separate store and does not use this setting.

This project was created using `bun init` in bun v1.3.9. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.
