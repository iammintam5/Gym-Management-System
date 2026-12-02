# API and ONNX container

This provider-neutral build was originally prepared for a Render trial. The verified cloud demo uses [Azure Container Apps](../azure/README.md). It runs NestJS and a persistent Buffalo_m Python/ONNX worker as a non-root user.

## Build

From the repository root:

```sh
docker build -f deploy/render/Dockerfile -t aura-camera-api:test .
```

The default build downloads the official InsightFace archive, verifies its SHA-256 and each selected model, then retains only `det_2.5g.onnx` and `w600k_r50.onnx`. See the [manifest](../../apps/api/src/modules/face-recognition/runtime/buffalo_m/buffalo-m-manifest.json) and [license notice](../../apps/api/src/modules/face-recognition/runtime/buffalo_m/LICENSE.buffalo_m.txt). Pretrained weights have separate **non-commercial research** terms; the toolkit's MIT code license does not cover them.

`MODEL_STAGE` may reference a local image containing those verified files under `/opt/aura-models/buffalo_m`. This is optional; the default build uses the official download. Nothing under `docs/` is required. `.dockerignore` excludes Git metadata, local environments, downloaded weights, caches and member photos. Never pass credentials as build arguments.

## Run

Create an ignored environment file outside the build context:

```dotenv
PORT=10000
AURA_EXPECTED_SUPABASE_PROJECT_REF=YOUR_TEST_PROJECT_REF
DATABASE_URL=YOUR_TEST_CONNECTION_STRING
WEB_ORIGIN=https://YOUR_FRONTEND_HOST
JWT_ACCESS_SECRET=YOUR_RANDOM_ACCESS_SECRET
JWT_REFRESH_SECRET=YOUR_DIFFERENT_RANDOM_REFRESH_SECRET
FACE_STORAGE_PROVIDER=supabase
FACE_STORAGE_SUPABASE_URL=https://YOUR_TEST_PROJECT_REF.supabase.co
FACE_STORAGE_SERVICE_ROLE_KEY=YOUR_TEST_SERVICE_ROLE_KEY
FACE_STORAGE_BUCKET=YOUR_PRIVATE_BUCKET
FACE_ORPHAN_CLEANUP_ENABLED=false
```

The project reference must match both database and Storage. No developer project is selected by default. Set `sslmode=verify-full` on the real database URL.

```sh
docker run --rm --memory=2g --cpus=1 --env-file /path/outside/repo/camera-test.env -p 127.0.0.1:4300:10000 aura-camera-api:test
```

Startup validates project binding/private storage, checks database connectivity and warms ONNX before listening. Missing Python, models or configuration fail closed. Startup does not apply migrations or seed data. Health is at `/api/health`; protected camera endpoints still require authentication.

The local example exposes only the host loopback port. Phone access uses the trusted HTTPS frontend and API proxy. Set its server-side `API_INTERNAL_URL` to this API's `/api` base URL.

## TLS and resources

The image trusts the public Supabase Root 2021 CA through `NODE_EXTRA_CA_CERTS`, without changing host trust or disabling certificate/hostname checks. CA source: `https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt`; SHA-256 certificate fingerprint: `80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA`.

The local 512 MiB / 0.1 CPU trial failed warm-up. Startup at 1 GiB / 0.5 CPU used approximately 572 MiB; the cloud demo uses 1 CPU / 2 GiB for headroom. These observations do not establish requirements for larger galleries or a recognition SLA. A deploy-ready Render Free profile is not provided.

Use one replica: camera grants and comparison frames are in memory. Enrolled images stay in private Supabase Storage. Restarts and scale-to-zero require fresh pairing. Retain the previous image digest and database for rollback.

## Packaging checks

```sh
node --test deploy/render/start-api.test.cjs
python -m unittest discover -s deploy/render -p test_download_models.py
```

The downloader unit test uses synthetic ZIP fixtures. A default Docker build additionally checks the real official archive and selected weights.
