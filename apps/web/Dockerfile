# SvelteKit built with adapter-node; runs as a server tier behind the ALB.
FROM node:24-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @bmscore/web...

FROM deps AS build
COPY apps/web apps/web
RUN pnpm --filter @bmscore/web build
RUN pnpm install --frozen-lockfile --prod --filter @bmscore/web...

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/web/build ./build
COPY --from=build /app/apps/web/node_modules ./node_modules
COPY --from=build /app/apps/web/package.json ./package.json

USER node
EXPOSE 3000
CMD ["node", "build/index.js"]
