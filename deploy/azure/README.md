# Azure camera API deployment

The NestJS API and Python ONNX worker run together in one container. PostgreSQL and enrolled face images remain in the configured Supabase project. The frontend uses the Next.js API proxy.

## Verified TEST profile

The academic TEST deployment uses **Malaysia West**, an Azure Container Apps **Express** environment and consumption billing:

| Setting                    | Value                                                     |
| -------------------------- | --------------------------------------------------------- |
| CPU / memory               | 1 vCPU / 2 GiB                                            |
| Minimum / maximum replicas | 0 / 1                                                     |
| Ingress                    | External HTTPS, target port 10000                         |
| Registry                   | Private Azure Container Registry, Basic                   |
| Image authentication       | User-assigned managed identity; registry-scoped `AcrPull` |
| Registry administrator     | Disabled                                                  |
| Centralized logs           | None; console streaming remains available                 |

Check the subscription's **Allowed resource deployment regions** policy and quota before choosing a location. Australia East was not permitted on the student subscription used here. A location in the general service list does not establish subscription eligibility. Do not remove the regional policy.

Express has a different configuration surface from standard environments. The verified Express configuration omits custom revision suffixes, custom termination grace periods and workload-profile pinning. HTTP startup/readiness/liveness probes use `/api/health`. No paid Dedicated profile is required.

## Build and publish

Use the [provider-neutral container build](../render/README.md). Sign into the intended subscription, check credits and spending protection, then create a separate TEST resource group and private registry in an allowed region.

For an existing registry, from the repository root:

```sh
docker build -f deploy/render/Dockerfile -t aura-camera-api:test .
az acr login --name YOUR_REGISTRY
docker tag aura-camera-api:test YOUR_REGISTRY.azurecr.io/aura-camera-api:demo
docker push YOUR_REGISTRY.azurecr.io/aura-camera-api:demo
```

Use the registry's actual login server. Deploy by immutable image digest and retain the previous digest for rollback. Create a user-assigned managed identity, grant it only `AcrPull` on this registry, and assign it to the app for image pulls. Keep registry administrator credentials disabled.

## Runtime configuration

Create the environment and app with the profile above. Configure these values on the **API**, not the frontend:

| Variable                                  | Configuration                                               |
| ----------------------------------------- | ----------------------------------------------------------- |
| `DATABASE_URL`                            | Secret: TEST connection string with `sslmode=verify-full`   |
| `FACE_STORAGE_SERVICE_ROLE_KEY`           | Secret: service-role key for the same TEST project          |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Separate random secrets                                     |
| `AURA_EXPECTED_SUPABASE_PROJECT_REF`      | Explicit TEST reference matching database and Storage URLs  |
| `FACE_STORAGE_SUPABASE_URL`               | `https://PROJECT_REF.supabase.co`                           |
| `FACE_STORAGE_PROVIDER`                   | `supabase`                                                  |
| `FACE_STORAGE_BUCKET`                     | Existing private bucket name                                |
| `WEB_ORIGIN`                              | Trusted frontend HTTPS origin                               |
| `PORT`                                    | `10000`                                                     |
| `FACE_ORPHAN_CLEANUP_ENABLED`             | `false` for the comparison trial; review cleanup separately |

The image sets Linux Python/model paths and worker limits. It validates project binding, checks database TLS and warms ONNX before listening. Apply repository migrations separately to the explicitly selected database first; startup does not run migrations or seed data.

The public Supabase CA is bundled via `NODE_EXTRA_CA_CERTS`. Keep certificate/hostname verification enabled. Never put credentials in Docker build arguments or `NEXT_PUBLIC_*` variables.

## Frontend and acceptance

1. Verify health 200, unauthenticated protected camera access 401, and console readiness after database/ONNX warm-up.
2. Set the frontend server's `API_INTERNAL_URL` to `https://YOUR_API_HOST/api`. Desktop and phone must use that same backend. Set API `WEB_ORIGIN` to the frontend HTTPS origin.
3. Sign in again if JWT secrets changed. Create fresh pairing after any API restart or scale-to-zero event.
4. Test enrollment, duplicate rejection and admission decisions with consented TEST data. Measure warm scans separately from startup/initial gallery loading. Health is not a recognition benchmark.

Camera grants, queues and comparison frames are in process memory. This release supports **one replica**. Restarts lose pairing and transient frames; private enrolled images and durable check-in/idempotency records remain in Supabase.

## Costs and rollback

Student credit is a trial allowance, not permanently free hosting. Retain spending protection and check actual usage. Cost reports/budgets can be delayed and are not an immediate hard stop. Registry storage can incur fees even when the app is stopped.

Rollback to the previous image digest or restore the frontend proxy's local API URL, restart the frontend, and pair again. Do not reseed or alter the database as a deployment rollback. Stop the trial app after measurements and review retained registry resources separately.
