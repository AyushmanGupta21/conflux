import { LOCAL_DEV_ENV, loadServerConfig } from "@conflux/config";
import { createDb, pingDb } from "@conflux/db";
import { Redis } from "ioredis";
import { connect as connectNats, type NatsConnection } from "nats";
import { buildApp } from "./app";
import { authRoutes } from "./auth/authRoutes";
import { projectRoutes } from "./projects/projectRoutes";
import { taskRoutes } from "./tasks/taskRoutes";
import { agentRoutes } from "./agents/agentRoutes";
import { workRoutes } from "./agents/workRoutes";
import { changesetRoutes } from "./agents/changesetRoutes";
import { snapshotRoutes } from "./agents/snapshotRoutes";
import { chatRoutes } from "./chat/chatRoutes";
import { invitationRoutes } from "./projects/invitationRoutes";
import { CollabService } from "./collab/collabService";
import { collabRoutes } from "./collab/collabRoutes";
import { startEventConsumer } from "./realtime/natsConsumer";
import { ensureEventStream, OutboxPublisher } from "./realtime/outboxPublisher";
import { MemoryPresenceHub } from "./realtime/presenceHub";
import { connectNatsInBackground } from "./realtime/natsConnector";
import { describeNatsOptions, natsConnectionOptions } from "./realtime/natsOptions";
import { outboxFamilies, poolFamilies, realtimeFamilies } from "./metrics/sources";
import { RealtimeCluster } from "./realtime/realtimeCluster";
import { RetentionSweeper } from "./maintenance/retentionSweeper";
import { StaleRunSweeper } from "./maintenance/staleRunSweeper";
import { RealtimeGateway } from "./realtime/realtimeServer";
import { createOidcProvider } from "./auth/identityProvider";
import { SessionService } from "./auth/sessionService";
import { dbAuditSink, redisRevocationStore } from "./auth/stores";
import { createTokenSigner } from "./auth/tokens";

/**
 * API process entry point. In development, unset variables fall back to the local
 * compose stack; production must provide everything (validated by @conflux/config).
 */
const env = process.env["NODE_ENV"] === "production" ? process.env : { ...LOCAL_DEV_ENV, ...process.env };
const config = loadServerConfig(env);

const database = createDb(config.DATABASE_URL, { max: config.DATABASE_POOL_MAX });
// The outbox publisher works across tenants and uses the narrowly-granted worker role.
const workerDatabase = createDb(config.WORKER_DATABASE_URL ?? config.DATABASE_URL, { max: 2 });
// Keep-alive stops idle sockets being silently dropped by NAT/port forwarders; the command
// timeout bounds every Redis call so a dead socket degrades to the database fallback
// instead of stalling requests.
const redis = new Redis(config.REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  keepAlive: 10_000,
  connectTimeout: 2_000,
  commandTimeout: 1_000,
});
await redis.connect().catch(() => undefined);
// NATS (event fan-out, realtime cluster) connects in the background: an unreachable NATS at
// start-up no longer disables realtime until a restart (see the wiring below).
let nats: NatsConnection | null = null;
// Credentials/TLS from the validated config (production refuses an unauthenticated remote NATS).
const natsOptions = natsConnectionOptions(config);

if (!config.OIDC_ISSUER || !config.OIDC_CLIENT_ID) throw new Error("OIDC_ISSUER and OIDC_CLIENT_ID are required.");

const tokens = await createTokenSigner({
  audience: config.AUTH_AUDIENCE,
  ttlSeconds: config.AUTH_ACCESS_TOKEN_TTL_SECONDS,
  privateJwk: config.AUTH_SIGNING_JWK,
});
const sessions = new SessionService({
  db: database.db,
  revocations: redisRevocationStore(redis),
  audit: dbAuditSink(database.db),
  accessTtlSeconds: config.AUTH_ACCESS_TOKEN_TTL_SECONDS,
  refreshIdleDays: config.AUTH_REFRESH_IDLE_DAYS,
  refreshAbsoluteDays: config.AUTH_REFRESH_ABSOLUTE_DAYS,
});
const identity = createOidcProvider({
  issuer: config.OIDC_ISSUER,
  clientId: config.OIDC_CLIENT_ID,
  clientSecret: config.OIDC_CLIENT_SECRET,
  redirectUri: config.OIDC_REDIRECT_URI,
  scopes: config.OIDC_SCOPES,
  allowInsecure: config.NODE_ENV !== "production",
});

const collab = new CollabService(database.db);

const app = await buildApp({
  config,
  auth: { sessions, tokens },
  db: database.db,
  rateLimitRedis: redis,
  routes: [
    authRoutes({ identity, sessions, tokens, rateLimit: { max: 20, timeWindow: "1 minute" } }),
    projectRoutes({ db: database.db }),
    taskRoutes({ db: database.db }),
    agentRoutes({ db: database.db }),
    workRoutes({ db: database.db }),
    changesetRoutes({ db: database.db }),
    snapshotRoutes({ db: database.db }),
    chatRoutes({ db: database.db }),
    invitationRoutes({ db: database.db }),
    collabRoutes({ db: database.db, collab }),
  ],
  // Scrapes run after listen(), so the gateway below exists by then.
  ...(config.METRICS_TOKEN
    ? {
        metrics: {
          token: config.METRICS_TOKEN,
          version: config.SERVICE_VERSION,
          collect: async () => [
            ...poolFamilies({ app: database.pool, worker: workerDatabase.pool }),
            ...(await outboxFamilies(workerDatabase.db)),
            ...realtimeFamilies({ connections: gateway.connectionCount(), natsConnected: nats !== null && !nats.isClosed() }),
          ],
        },
      }
    : {}),
  readiness: {
    postgres: () => pingDb(database.pool),
    redis: async () => {
      if ((await redis.ping()) !== "PONG") throw new Error("redis not ready");
    },
    nats: async () => {
      if (!nats || nats.isClosed()) throw new Error("nats not connected");
      await nats.flush();
    },
  },
});

const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, "shutting down");
  natsConnector.stop();
  await sweeper.stop();
  await staleRuns.stop();
  await publisher?.stop();
  cluster.stop();
  presence.stop();
  await gateway.close();
  await app.close();
  await Promise.allSettled([database.close(), workerDatabase.close(), redis.quit(), revocations.quit(), nats?.drain()]);
  process.exit(0);
};
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

// Realtime (TASK-COLLAB-001..007, PRESENCE-001..007): same process for now, own module boundary.
// Live document edits and presence reach the sockets of the other API instances over NATS.
const cluster = new RealtimeCluster(null, (level, message, extra) => app.log[level](extra ?? {}, message));
const gateway = new RealtimeGateway({
  db: database.db,
  tokens,
  sessions,
  allowedOrigins: config.CORS_ALLOWED_ORIGINS,
  collab,
  cluster,
  log: (level, message, extra) => app.log[level](extra ?? {}, message),
});
const presence = new MemoryPresenceHub(gateway, database.db, cluster);
gateway.setPresence(presence);
cluster.start();
gateway.attach(app.server);
setInterval(() => collab.evictIdle(10 * 60_000, (id) => gateway.isDocumentJoined(id)), 60_000).unref();

// Cross-tenant retention (expired changeset contents, published outbox rows, expired
// idempotency keys) on the worker connection, in small batches (migration 0009 grants).
const sweeper = new RetentionSweeper({ db: workerDatabase.db, log: (level, message, extra) => app.log[level](extra ?? {}, message) });
sweeper.start();
// Runs whose agent stopped heart-beating are handed off every minute, not only when another
// agent asks for work (discovery on the worker role, handoff in the run's own tenant).
const staleRuns = new StaleRunSweeper({
  workerDb: workerDatabase.db,
  appDb: database.db,
  log: (level, message, extra) => app.log[level](extra ?? {}, message),
});
staleRuns.start();

let publisher: OutboxPublisher | null = null;
// Committed events wait in the outbox while NATS is unreachable and are published (in order)
// once it is back; sockets fill any gap from Postgres.
const natsConnector = connectNatsInBackground({
  connect: connectNats,
  options: natsOptions,
  log: (level, message, extra) => app.log[level](extra ?? {}, message),
  onConnected: async (nc) => {
    nats = nc;
    await ensureEventStream(nc).catch((error: unknown) => app.log.warn({ error: String(error) }, "could not ensure the event stream"));
    publisher = new OutboxPublisher({ db: workerDatabase.db, js: nc.jetstream(), log: (level, message) => app.log[level](message) });
    publisher.start();
    startEventConsumer(nc, gateway, (message) => app.log.warn(message));
    cluster.attach(nc);
  },
});

// Revoked sessions lose their sockets immediately (plan §5).
const revocations = redis.duplicate();
await revocations.subscribe("cfx:session-revoked").catch(() => undefined);
revocations.on("message", (_channel: string, sessionId: string) => gateway.revokeSession(sessionId));

app.log.info({ nats: describeNatsOptions(natsOptions) }, "NATS client configured");
if (!config.METRICS_TOKEN) app.log.info("METRICS_TOKEN is not set: GET /metrics is disabled.");

if (!config.AUTH_SIGNING_JWK) {
  app.log.warn("AUTH_SIGNING_JWK is not set: using a process-local signing key (development only); tokens reset on restart.");
}

await app.listen({ host: config.API_HOST, port: config.API_PORT });
