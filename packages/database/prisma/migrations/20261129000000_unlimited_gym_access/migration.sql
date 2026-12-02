-- Unlimited Gym admission; preserve purchased prices, usage counters, historical ledgers and CLASS quotas.
BEGIN;
UPDATE "plan_entitlements" pe SET "allocated" = NULL
FROM "service_types" st
WHERE pe."service_type_id" = st."id" AND st."code" = 'GYM_ACCESS' AND pe."allocated" IS NOT NULL;
UPDATE "subscription_quotas" sq SET "allocated" = NULL, "updated_at" = CURRENT_TIMESTAMP
FROM "service_types" st
WHERE sq."service_type_id" = st."id" AND st."code" = 'GYM_ACCESS' AND sq."allocated" IS NOT NULL;
COMMIT;
