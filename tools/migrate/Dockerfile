# The database preparation image (T-0044). Built from the repository root:
#   docker build -f tools/migrate/Dockerfile .
# It runs `node db/prepare.mjs` as a one-off Fargate task inside the VPC: roles.sql, the service roles' passwords and grants, then
# every schema's migrations with Atlas. It carries psql and the Atlas binary, which the service images must not, so it is its own
# image (zuz/migrate in ECR, built by release.yml next to api, worker and admin). The Atlas version is pinned in three places kept
# equal (db/README.md): the ARG below, ATLAS_IMAGE in db/migrate.mjs (db/migrate.test.mjs checks it) and ATLAS_VERSION/ATLAS_SHA256 in ci.yml.
ARG ATLAS_IMAGE=arigaio/atlas:1.3.8
FROM ${ATLAS_IMAGE} AS atlas

FROM node:22.22.0-bookworm-slim@sha256:dd9d21971ec4395903fa6143c2b9267d048ae01ca6d3ea96f16cb30df6187d94
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=atlas /atlas /usr/local/bin/atlas
WORKDIR /app
COPY --chown=node:node db ./db
USER node
# Atlas and psql write their scratch files under HOME; the task mounts a volume at /tmp and has a read-only root.
ENV HOME=/tmp
CMD ["node", "db/prepare.mjs"]
