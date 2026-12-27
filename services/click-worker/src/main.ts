import { hostname } from 'node:os';

import { Redis } from 'ioredis';
import { Pool } from 'pg';

import { loadConfig } from './config';
import { openGeo } from './geo';
import { healthReport, pipelineStats, startHealthServer } from './health';
import { ClickWorker } from './worker';
import { ensurePartitions, pruneVisitorSets } from './writer';

const STOP_DEADLINE_MS = 8000;

/** One JSON line per event, so the logs are greppable and parseable alike. */
function log(event: string, data: Record<string, unknown> = {}): void {
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), service: 'click-worker', event, ...data })}\n`,
  );
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const config = loadConfig();
  const geo = await openGeo(config.geoipDbPath);
  if (geo.problem !== null) log('geoip_unavailable', { detail: geo.problem });

  // Prisma's `?schema=public` is not a libpq parameter; pg ignores unknown
  // query parameters, so the same DATABASE_URL works here unchanged.
  const pool = new Pool({ connectionString: config.databaseUrl, max: 4 });
  // `pg` emits 'error' on a connection that drops, and with no listener that ends the
  // process. A query in flight still rejects, and the loop retries its batch.
  pool.on('connect', (client) => {
    client.on('error', (error) => log('postgres_connection_lost', { error: String(error) }));
  });
  pool.on('error', () => undefined);
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null, lazyConnect: false });
  let redisDown = false;
  redis.on('error', (error) => {
    // Once per outage: the client tries again every two seconds.
    if (!redisDown) log('redis_connection_lost', { error: String(error) });
    redisDown = true;
  });
  redis.on('ready', () => {
    if (redisDown) log('redis_connection_back');
    redisDown = false;
  });

  const maintenance = async () => {
    const client = await pool.connect();
    try {
      const created = await ensurePartitions(client, new Date());
      const pruned = await pruneVisitorSets(client, new Date());
      log('maintenance', { partitionsCreated: created, visitorSetsPruned: pruned });
    } finally {
      client.release();
    }
  };
  await maintenance();
  const maintenanceTimer = setInterval(() => {
    maintenance().catch((error: unknown) => log('maintenance_failed', { error: String(error) }));
  }, 3_600_000);

  const worker = new ClickWorker({
    redis,
    pool,
    geo: geo.lookup,
    secret: config.visitorSecret,
    // Unique per process: a restarted worker must be a NEW consumer, so the
    // entries its predecessor held are reclaimed by XAUTOCLAIM rather than
    // silently inherited.
    consumer: `${hostname()}-${String(process.pid)}`,
    batchSize: config.batchSize,
    blockMs: config.blockMs,
    claimIdleMs: config.claimIdleMs,
    log,
  });

  const statsTimer = setInterval(() => log('stats', { ...worker.stats }), 60_000);
  const server = startHealthServer(
    config.healthPort,
    () => healthReport(redis, pool, geo.problem, config.version, startedAt),
    () => pipelineStats(redis, worker.stats),
  );

  let stopping = false;
  const shutdown = async (signal: string) => {
    stopping = true;
    log('stopping', { signal });
    // The last resort, for a Postgres that hangs. Docker kills at ten seconds, and what
    // was not finished is still in the stream.
    setTimeout(() => {
      log('stop_timed_out', { ...worker.stats });
      process.exit(0);
    }, STOP_DEADLINE_MS).unref();
    clearInterval(maintenanceTimer);
    clearInterval(statsTimer);
    server.close();
    await worker.stop();
    redis.disconnect();
    await pool.end();
    log('stopped', { ...worker.stats });
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  // Last, because it waits for Redis: until then /health answers and a stop works.
  try {
    await worker.ensureGroup();
  } catch (error) {
    if (stopping) return;
    throw error;
  }
  if (stopping) return;
  worker.start();
  log('started', {
    healthPort: config.healthPort,
    batchSize: config.batchSize,
    geoip: geo.problem === null,
  });
}

main().catch((error: unknown) => {
  log('fatal', { error: String(error) });
  process.exit(1);
});
