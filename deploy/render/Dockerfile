ARG MODEL_STAGE=downloaded-models
FROM node:24-bookworm-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@10.32.1 --activate
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
COPY apps/api ./apps/api
COPY apps/web/package.json ./apps/web/package.json
RUN pnpm install --frozen-lockfile --prod=false --filter @gym/api...
# Client generation never connects to this build-only placeholder database.
RUN DATABASE_URL=postgresql://unused:unused@127.0.0.1:5432/build_only pnpm -r --filter @gym/api... run build
RUN pnpm --filter @gym/api --prod deploy --legacy /out/api
RUN cp -a apps/api/dist /out/api/dist

FROM python:3.12-slim-bookworm AS python-runtime
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 libstdc++6 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY deploy/render/requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt

FROM python-runtime AS downloaded-models
COPY deploy/render/download-models.py /tmp/download-models.py
COPY apps/api/src/modules/face-recognition/runtime/buffalo_m/buffalo-m-manifest.json /tmp/manifest.json
RUN python /tmp/download-models.py /tmp/manifest.json /opt/aura-models/buffalo_m

# Local validation may reuse an image containing the exact checksum-pinned
# weights. Render leaves MODEL_STAGE at its official-download default.
FROM ${MODEL_STAGE} AS selected-models

FROM python-runtime AS runtime
COPY --from=build /usr/local/bin/node /usr/local/bin/node
RUN groupadd --gid 10001 aura && useradd --uid 10001 --gid aura --create-home aura
WORKDIR /app
COPY --from=build --chown=aura:aura /out/api/node_modules ./node_modules
COPY --from=build --chown=aura:aura /out/api/package.json ./package.json
COPY --from=build --chown=aura:aura /out/api/dist ./dist
COPY --from=selected-models --chown=aura:aura /opt/aura-models /opt/aura-models
COPY --chown=aura:aura deploy/render/start-api.cjs ./start-api.cjs
COPY --chown=aura:aura deploy/render/supabase-root-2021.crt ./certs/supabase-root-2021.crt
ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=128 \
    NODE_EXTRA_CA_CERTS=/app/certs/supabase-root-2021.crt \
    FACE_V2_AI_ENABLED=true \
    FACE_V2_PYTHON_PATH=/usr/local/bin/python \
    FACE_V2_MODEL_DIR=/opt/aura-models/buffalo_m \
    FACE_V2_STARTUP_TIMEOUT_MS=120000 \
    FACE_V2_INFERENCE_TIMEOUT_MS=5000 \
    FACE_V2_INTRA_THREADS=1 \
    OMP_NUM_THREADS=1 \
    OPENBLAS_NUM_THREADS=1 \
    MKL_NUM_THREADS=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
USER aura
EXPOSE 10000
CMD ["node", "start-api.cjs"]
