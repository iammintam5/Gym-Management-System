import { Prisma } from '@gym/database';

export interface LiveCameraSessionRow {
  id: string;
  userId: string;
  expiresAt: Date;
  isActive: boolean;
  roleCodes: string[];
}

/**
 * One fresh PostgreSQL snapshot instead of Prisma's nested relation reads.
 * No cache, expiry filtering or permission decision here: callers must sample a
 * fresh clock AFTER awaiting this read and retain their grant/revision fences.
 * Transactional FOR SHARE commit guards are deliberately separate and unchanged.
 */
export async function readLiveCameraSessions(
  client: Pick<Prisma.TransactionClient, '$queryRaw'>,
  sessionIds: readonly string[],
): Promise<LiveCameraSessionRow[]> {
  if (
    sessionIds.length < 1 ||
    sessionIds.length > 2 ||
    sessionIds.some(
      (id) =>
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        ),
    )
  ) {
    throw new Error('Expected one or two valid camera session identifiers');
  }
  return client.$queryRaw<LiveCameraSessionRow[]>(Prisma.sql`
    /* camera-live-staff-sessions-v1 */
    SELECT s."id", s."user_id" AS "userId", s."expires_at" AS "expiresAt",
           u."is_active" AS "isActive",
           ARRAY(
             SELECT r."code"::text
             FROM "user_roles" ur
             JOIN "roles" r ON r."id" = ur."role_id"
             WHERE ur."user_id" = u."id"
             ORDER BY ur."role_id" ASC
           ) AS "roleCodes"
    FROM "auth_sessions" s
    JOIN "users" u ON u."id" = s."user_id"
    WHERE s."id" IN (${Prisma.join(sessionIds.map((id) => Prisma.sql`${id}::uuid`))})
  `);
}
