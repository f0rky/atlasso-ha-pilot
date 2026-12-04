# Candidate recipe only. Supply a reviewed official Node 22 bookworm-slim image
# pinned by sha256 through NODE_BASE before image qualification. No implicit pull/tag.
ARG NODE_BASE=docker.io/library/node:22.23.4-bookworm-slim@sha256:aaa4b5baf1ecff3b283486bb1f90405cdda225a3e6f79660d2c559fa510a7292
FROM ${NODE_BASE} AS dependencies
WORKDIR /app
RUN node -e "if (process.versions.node.split('.')[0] !== '22') process.exit(1)"
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ pkg-config libcairo2-dev libpango1.0-dev \
    libjpeg62-turbo-dev libgif-dev librsvg2-dev \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm_config_build_from_source=true npm_config_nodedir=/usr/local npm rebuild canvas \
    && npm cache clean --force

FROM ${NODE_BASE} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3007 \
    ATLASSO_DATA_DIR=/data \
    NODE_EXTRA_CA_CERTS=/app/ha-package/pilot-ca.crt
RUN apt-get update && apt-get install -y --no-install-recommends \
    libcairo2 libpango-1.0-0 libpangocairo-1.0-0 libjpeg62-turbo \
    libgif7 librsvg2-2 fonts-dejavu-core python3 util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data && chown node:node /data
COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node server.js auth.js db.js atlasso-id.js lookup-plugins.js openfoodfacts.js product-cache.js resolution-core.js ./
COPY --chown=node:node ha-runtime.js ha-schema.js ha-config.js ha-connection.js ha-ingress.js ha-provider.js identity-store.js html-pages.js ./
COPY --chown=node:node ha-package/options.js ha-package/launcher.js ha-package/bootstrap.py ./ha-package/
COPY --chown=node:node ha-package/pilot-ca.crt ./ha-package/
COPY --chown=node:node public ./public
COPY --chown=node:node migrations ./migrations
USER node
EXPOSE 3007
CMD ["node", "server.js"]

# Qualification adds tests and source metadata; runtime includes Python for the HA-only bootstrap.
FROM runtime AS qualification
USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3 \
    && rm -rf /var/lib/apt/lists/*
COPY --chown=node:node selftest.js auth-hardening.test.js Dockerfile .dockerignore ./
COPY --chown=node:node tests ./tests
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node ha-package/.qualification/atlasso ./ha-package/atlasso
COPY --chown=node:node ha-package/staging.json ha-package/repository.yaml ./ha-package/
USER node
CMD ["node", "server.js", "--selftest"]

FROM runtime AS app

USER root
CMD ["python3", "ha-package/bootstrap.py"]
