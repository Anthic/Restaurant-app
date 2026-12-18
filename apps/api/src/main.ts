import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { createApp } from './app.setup';
import { loadEnv } from './config/env';
import { LifecycleService } from './lifecycle/lifecycle.module';

const CLOSE_TIMEOUT_MS = 20_000;

async function bootstrap() {
  const env = loadEnv(); // fail fast on bad config
  const log = new Logger('Bootstrap');
  const app = await createApp(env);

  // ---- graceful shutdown ----
  // 1) /health/ready turns 503 so the load balancer stops sending new requests
  // 2) wait SHUTDOWN_DRAIN_MS so it notices
  // 3) app.close(): stop accepting, let in-flight requests finish, THEN close the DB pool
  // 4) if anything hangs, force exit so we never become a zombie
  const lifecycle = app.get(LifecycleService);
  let stopping = false;
  const stop = async (reason: string, exitCode: number) => {
    if (stopping) return;
    stopping = true;
    lifecycle.beginShutdown();
    log.warn(`${reason}: draining ${env.SHUTDOWN_DRAIN_MS}ms, then closing`);
    setTimeout(() => {
      log.error('shutdown timed out, forcing exit');
      process.exit(1);
    }, env.SHUTDOWN_DRAIN_MS + CLOSE_TIMEOUT_MS).unref();
    try {
      await new Promise((r) => setTimeout(r, env.SHUTDOWN_DRAIN_MS));
      await app.close();
      process.exit(exitCode);
    } catch (e) {
      log.error(`error while closing: ${(e as Error).message}`);
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void stop('SIGTERM', 0));
  process.on('SIGINT', () => void stop('SIGINT', 0));
  // Unknown state = unsafe to keep serving orders. Finish what is in flight, exit, let the supervisor restart us.
  process.on('uncaughtException', (e) => {
    log.error(`uncaughtException: ${e.message}`, e.stack);
    void stop('uncaughtException', 1);
  });
  process.on('unhandledRejection', (r) => {
    log.error(`unhandledRejection: ${r instanceof Error ? r.message : String(r)}`);
    void stop('unhandledRejection', 1);
  });

  await app.listen(env.PORT, '0.0.0.0');
  log.log(`API listening on http://localhost:${env.PORT}`);
}

bootstrap().catch((err) => {
  console.error(err);
  process.exit(1);
});
