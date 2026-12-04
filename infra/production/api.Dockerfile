# syntax=docker/dockerfile:1.7
#
# CONFLUX API image (apps/api). One image serves two purposes:
#   - the API process (HTTP /api/v1, /healthz, /readyz and the /realtime WebSocket on one port)
#   - the one-shot migrator (packages/db/src/cli/migrate.ts)
#
# Build from the repository root (the build context must be the monorepo):
#   docker build -f infra/production/api.Dockerfile -t conflux-api:<version> .
#
# STATUS: written for docs/ops/production-deployment.md; NOT yet built or tested in CI.
# Build it and run the staging rehearsal (docs/ops/launch-checklist.md) before relying on it.
#
# The API has no compile step today: `@conflux/api` runs TypeScript through tsx
# (apps/api/package.json "start": "tsx src/server.ts"). The image therefore keeps tsx (a
# devDependency) and starts Node with `--import tsx`, which is equivalent and keeps Node as
# PID 1's direct child so SIGTERM reaches server.ts's graceful shutdown (server.ts:101-110).

ARG NODE_VERSION=22.14.0

FROM node:${NODE_VERSION}-alpine AS deps
WORKDIR /app
# pnpm version pinned by the root package.json "packageManager" field.
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate

# Workspace manifests first so dependency installation is cached independently of sources.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/ packages/
COPY apps/api/ apps/api/
# The lockfile has an importer for the desktop app; its manifest keeps the workspace shape
# identical to the lockfile. Nothing from the desktop app is installed.
COPY apps/desktop/package.json apps/desktop/package.json

# Installs @conflux/api and its workspace dependencies only (@conflux/config, @conflux/db,
# @conflux/permissions). devDependencies are included on purpose: tsx runs the sources.
RUN pnpm install --frozen-lockfile --filter "@conflux/api..." --filter "@conflux/db..."

FROM node:${NODE_VERSION}-alpine AS runtime
ENV NODE_ENV=production \
    API_HOST=0.0.0.0 \
    API_PORT=4000
WORKDIR /app
COPY --from=deps --chown=root:root /app /app
# Runs unprivileged; the process never writes to its own files.
USER node
WORKDIR /app/apps/api
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${API_PORT}/healthz" >/dev/null || exit 1
CMD ["node", "--import", "tsx", "src/server.ts"]
