import type { LightMyRequestResponse } from "fastify";
import type { FastifyInstance } from "fastify";
import { createDb, type DbHandle } from "@conflux/db";
import { TEST_APP_URL, resetTestDatabase } from "@conflux/db/testing";
import { buildApp } from "../app";
import { authRoutes } from "../auth/authRoutes";
import type { IdentityProvider } from "../auth/identityProvider";
import { SessionService } from "../auth/sessionService";
import { dbAuditSink, memoryRevocationStore } from "../auth/stores";
import { createTokenSigner, type TokenSigner } from "../auth/tokens";
import { projectRoutes } from "../projects/projectRoutes";
import { taskRoutes } from "../tasks/taskRoutes";
import { agentRoutes } from "../agents/agentRoutes";
import { workRoutes } from "../agents/workRoutes";
import { changesetRoutes } from "../agents/changesetRoutes";
import { snapshotRoutes } from "../agents/snapshotRoutes";
import { chatRoutes } from "../chat/chatRoutes";
import { invitationRoutes } from "../projects/invitationRoutes";
import { CollabService } from "../collab/collabService";
import { collabRoutes } from "../collab/collabRoutes";

/**
 * Integration harness: real Postgres (conflux_test, app role with RLS), real sessions
 * and tokens. Users are provisioned through the same SessionService path as a real
 * OIDC sign-in; only the IdP leg is skipped (it has its own Keycloak tests).
 */
export interface Harness {
  app: FastifyInstance;
  db: DbHandle;
  sessions: SessionService;
  tokens: TokenSigner;
  collab: CollabService;
  signUp: (name: string) => Promise<TestUser>;
  /** Adds `user` to the project the only way there is: `by` invites, `user` accepts. Returns the accept response. */
  addMember: (by: TestUser, projectId: string, user: TestUser, role: string) => Promise<LightMyRequestResponse>;
  close: () => Promise<void>;
}

export interface TestUser {
  userId: string;
  orgId: string;
  token: string;
  headers: Record<string, string>;
}

const noIdp: IdentityProvider = {
  publicConfig: async () => {
    throw new Error("not used");
  },
  exchangeCode: async () => {
    throw new Error("not used");
  },
};

export async function createHarness(
  extraRoutes: Array<(api: FastifyInstance) => Promise<void>> = [],
  options: { poolMax?: number } = {},
): Promise<Harness> {
  await resetTestDatabase();
  // The load test (scripts/loadTest.ts) runs with the production pool size.
  const db = createDb(TEST_APP_URL, { max: options.poolMax ?? 10 });
  const tokens = await createTokenSigner({ audience: "conflux-api", ttlSeconds: 900 });
  const sessions = new SessionService({
    db: db.db,
    revocations: memoryRevocationStore(),
    audit: dbAuditSink(db.db),
    accessTtlSeconds: 900,
    refreshIdleDays: 14,
    refreshAbsoluteDays: 30,
  });
  const collab = new CollabService(db.db);
  const app = await buildApp({
    config: { NODE_ENV: "test", LOG_LEVEL: "silent", SERVICE_VERSION: "test", CORS_ALLOWED_ORIGINS: [] },
    auth: { sessions, tokens },
    db: db.db,
    routes: [authRoutes({ identity: noIdp, sessions, tokens }), projectRoutes({ db: db.db }), taskRoutes({ db: db.db }), agentRoutes({ db: db.db }), workRoutes({ db: db.db }), changesetRoutes({ db: db.db }), snapshotRoutes({ db: db.db }), chatRoutes({ db: db.db }), invitationRoutes({ db: db.db }), collabRoutes({ db: db.db, collab }), ...extraRoutes],
  });

  let n = 0;
  const signUp = async (name: string): Promise<TestUser> => {
    n += 1;
    const subject = `${name}-${Date.now()}-${n}`;
    const session = await sessions.signIn(
      { issuer: "https://idp.test", subject, email: `${subject}@test.local`, emailVerified: true, name },
      { deviceId: `device-${subject}` },
    );
    const { token } = await tokens.sign({ userId: session.user.id, sessionId: session.sessionId, deviceId: `device-${subject}` });
    return {
      userId: session.user.id,
      orgId: session.organizations[0]!.id,
      token,
      headers: { authorization: `Bearer ${token}` },
    };
  };

  const addMember = async (by: TestUser, projectId: string, user: TestUser, role: string) => {
    const invite = await app.inject({ method: "POST", url: `/api/v1/projects/${projectId}/members`, headers: by.headers, payload: { user_id: user.userId, role } });
    if (invite.statusCode !== 201) return invite;
    const invitationId = invite.json().data.invitation_id as string;
    return app.inject({ method: "POST", url: `/api/v1/me/invitations/${invitationId}/accept`, headers: user.headers });
  };

  return {
    app,
    db,
    sessions,
    tokens,
    collab,
    signUp,
    addMember,
    close: async () => {
      await app.close();
      await db.close();
    },
  };
}

let keySeq = 0;
export function idemKey(): string {
  keySeq += 1;
  return `op_test_${Date.now()}_${keySeq}`;
}
