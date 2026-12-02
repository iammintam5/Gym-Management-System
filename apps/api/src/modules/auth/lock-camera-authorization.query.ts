import { Prisma } from '@gym/database';

export type LockedCameraAuthorizationRow =
  | { kind: 'USER'; id: string; is_active: boolean }
  | { kind: 'SESSION'; id: string; user_id: string; expires_at: Date }
  | { kind: 'ROLE'; code: string };

/**
 * Keep users -> sessions -> role assignments and ascending row lock order.
 * Each scalar count consumes the preceding MATERIALIZED locking stage completely
 * before the next stage can emit a row to LockRows. Do not remove the dependencies
 * or combine this statement with an idempotency lock/read (different snapshots).
 * Callers still validate all returned values, and repeat at the commit boundary.
 */
export async function lockCameraAuthorizationRows(
  tx: Prisma.TransactionClient,
  actorId: string,
  sortedUserIds: readonly string[],
  sortedSessionIds: readonly string[],
): Promise<LockedCameraAuthorizationRow[]> {
  return tx.$queryRaw<LockedCameraAuthorizationRow[]>(Prisma.sql`
    /* camera-authorization-locks-v1 */
    WITH locked_users AS MATERIALIZED (
      SELECT u."id", u."is_active" FROM "users" u
      WHERE u."id" IN (${Prisma.join(sortedUserIds.map((id) => Prisma.sql`${id}::uuid`))})
      ORDER BY u."id" ASC FOR SHARE OF u
    ), locked_sessions AS MATERIALIZED (
      SELECT s."id", s."user_id", s."expires_at" FROM "auth_sessions" s
      WHERE s."id" IN (${Prisma.join(sortedSessionIds.map((id) => Prisma.sql`${id}::uuid`))})
        AND (SELECT count(*) FROM locked_users) >= 0
      ORDER BY s."id" ASC FOR SHARE OF s
    ), locked_roles AS MATERIALIZED (
      SELECT r."code"::text AS "code" FROM "user_roles" ura
      JOIN "roles" r ON r."id" = ura."role_id"
      WHERE ura."user_id" = ${actorId}::uuid
        AND (SELECT count(*) FROM locked_sessions) >= 0
      ORDER BY ura."role_id" ASC FOR SHARE OF ura
    )
    SELECT 'USER'::text AS kind, "id", "is_active", NULL::uuid AS user_id,
      NULL::timestamptz AS expires_at, NULL::text AS code FROM locked_users
    UNION ALL
    SELECT 'SESSION', "id", NULL::boolean, "user_id", "expires_at", NULL::text FROM locked_sessions
    UNION ALL
    SELECT 'ROLE', NULL::uuid, NULL::boolean, NULL::uuid, NULL::timestamptz, "code" FROM locked_roles
  `);
}
