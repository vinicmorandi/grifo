import * as logfire from '@pydantic/logfire-node';

/**
 * Preloaded with `node --import` before any entry point, because the
 * auto-instrumentations work by patching `pg`, `http` and `undici` as they are
 * loaded: a module imported before this runs keeps its unpatched version and
 * never produces a span.
 *
 * No token means no export, not a crash: tests, CI and a fresh clone run without
 * Logfire, and only an environment that sets LOGFIRE_TOKEN ships telemetry.
 */
logfire.configure({
  serviceName: 'grifo',
  serviceVersion: process.env.npm_package_version,
  environment: process.env.NODE_ENV ?? 'development',
  sendToLogfire: 'if-token-present',
  nodeAutoInstrumentations: {
    // Every module load and file read becomes a span; noise that buries the
    // requests, queries and model calls this is here to show.
    '@opentelemetry/instrumentation-fs': { enabled: false },
  },
});
