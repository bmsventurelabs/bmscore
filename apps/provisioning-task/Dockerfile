# Build context is the monorepo root — the workspace lockfile and the shared packages
# must both be visible for a reproducible install.
FROM node:24-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

# ---- dependencies -----------------------------------------------------------
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/control-plane/package.json packages/control-plane/
COPY packages/tenant-db/package.json packages/tenant-db/
COPY apps/provisioning-task/package.json apps/provisioning-task/
# --frozen-lockfile makes an out-of-date lockfile a build failure rather than a
# silently different dependency tree.
RUN pnpm install --frozen-lockfile --filter @bmscore/provisioning-task...

# ---- build ------------------------------------------------------------------
FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY packages/control-plane packages/control-plane
COPY packages/tenant-db packages/tenant-db
COPY apps/provisioning-task apps/provisioning-task
RUN pnpm exec tsc -b apps/provisioning-task
# Strip dev dependencies from the tree that ships.
RUN pnpm install --frozen-lockfile --prod --filter @bmscore/provisioning-task...

# ---- runtime ----------------------------------------------------------------
FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/provisioning-task/dist ./apps/provisioning-task/dist
COPY --from=build /app/apps/provisioning-task/node_modules ./apps/provisioning-task/node_modules
COPY --from=build /app/apps/provisioning-task/package.json ./apps/provisioning-task/package.json

# Never run as root.
USER node

# One-shot task: runs to completion and exits. A non-zero exit is what tells Step
# Functions the provisioning step failed.
CMD ["node", "apps/provisioning-task/dist/index.js"]
