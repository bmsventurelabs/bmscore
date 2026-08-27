# Build context is the monorepo root — the workspace lockfile and the shared packages
# must both be visible for a reproducible install.
#
# Unlike the other four deployables this ships as a **Lambda** image, so the runtime
# stage is AWS's Node base image rather than `node:alpine`: it carries the Runtime
# Interface Client that speaks Lambda's invocation protocol, and CMD names a handler
# rather than a script.
#
# A container image rather than a zip because this app imports `@bmscore/notifications`,
# and bundling a workspace package into a zip would mean introducing esbuild as a second
# packaging mechanism alongside the Docker one every other app here already uses.
FROM node:24-alpine AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# pnpm refuses to remove a modules directory non-interactively without this, which is
# what the --prod prune below does.
ENV CI=true
RUN corepack enable
WORKDIR /app

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./

# The whole `packages` tree, not just this app's runtime dependencies. `tsc -b` resolves
# the *TypeScript project reference* graph, which is wider than the dependency graph;
# copying a subset fails with a confusing TS5083 about a missing tsconfig.
COPY packages packages
COPY apps/email-sender apps/email-sender

RUN pnpm install --frozen-lockfile --filter @bmscore/email-sender...
RUN pnpm exec tsc -b apps/email-sender
RUN pnpm install --frozen-lockfile --prod --filter @bmscore/email-sender...

# ---- runtime ----------------------------------------------------------------
FROM public.ecr.aws/lambda/nodejs:22 AS runtime

# LAMBDA_TASK_ROOT is where the Runtime Interface Client resolves a handler from, so the
# layout under it has to match the module specifier in CMD.
COPY --from=build /app/node_modules ${LAMBDA_TASK_ROOT}/node_modules
COPY --from=build /app/packages ${LAMBDA_TASK_ROOT}/packages
COPY --from=build /app/apps/email-sender/dist ${LAMBDA_TASK_ROOT}/apps/email-sender/dist
COPY --from=build /app/apps/email-sender/node_modules ${LAMBDA_TASK_ROOT}/apps/email-sender/node_modules
COPY --from=build /app/apps/email-sender/package.json ${LAMBDA_TASK_ROOT}/apps/email-sender/package.json

# Overridden per function in AuthStack and SharedComputeStack — one image, three
# handlers, so a template change cannot reach one entry point and not the others.
CMD ["apps/email-sender/dist/sqs.handler"]
