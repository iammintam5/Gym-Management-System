'use strict';
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { createRequire } = require('node:module');
const { Client } = createRequire(require.resolve('@gym/database'))('pg');
const { createPrismaClient } = require('@gym/database');
const { localPostgres } = require('./local-postgres.cjs');
const {
  FaceEnrollmentV2Service,
} = require('../dist/modules/face-recognition/v2/face-enrollment-v2.service');
const check = (tx, params) =>
  FaceEnrollmentV2Service.prototype.lockAndAssertDualSessionsActiveInTx.call(
    {},
    tx,
    params,
  );
test(
  'P7-R3 ordered authorization locking query with real PostgreSQL interleavings',
  { timeout: 120000 },
  async (t) => {
    const cluster = await localPostgres();
    assert.equal(new URL(cluster.url).hostname, '127.0.0.1');
    // Prisma's pg adapter serializes datetimes in UTC. Use the same server
    // timezone for native pg interleaving connections and Prisma fixture writes.
    const localUrl = new URL(cluster.url);
    localUrl.searchParams.set('options', '-c timezone=UTC');
    const db = createPrismaClient(localUrl.href);
    const connections = [];
    t.after(async () => {
      await Promise.all(connections.map((c) => c.end()));
      await db.$disconnect();
      await cluster.stop();
    });
    const role = await db.role.create({
      data: { code: 'STAFF', name: 'Staff' },
    });
    async function fixture() {
      const actor = await db.user.create({
        data: {
          email: randomUUID() + '@example.invalid',
          passwordHash: 'test',
          roles: { create: { roleId: role.id } },
        },
      });
      const member = await db.user.create({
        data: {
          email: randomUUID() + '@example.invalid',
          passwordHash: 'test',
        },
      });
      const ids = [randomUUID(), randomUUID()].sort();
      await db.authSession.createMany({
        data: ids.map((id) => ({
          id,
          userId: actor.id,
          tokenHash: 'test',
          expiresAt: new Date(Date.now() + 60000),
        })),
      });
      return {
        actor,
        member,
        ids,
        params: {
          actorId: actor.id,
          deskSessionId: ids[0],
          phoneSessionId: ids[1],
          now: new Date(),
          additionalSharedUserIds: [member.id],
        },
      };
    }
    async function connection() {
      const c = new Client({ connectionString: localUrl.href });
      await c.connect();
      connections.push(c);
      c.pid = (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      return c;
    }
    const blocker = await connection(),
      scan = await connection(),
      observer = await connection();
    const adapter = (c) => ({
      $queryRaw: async (sql) => (await c.query(sql.text, sql.values)).rows,
    });
    async function blocked(pid, by) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const row = (
          await observer.query('SELECT pg_blocking_pids($1) AS pids', [pid])
        ).rows[0];
        if (row.pids.includes(by)) return;
        await delay(10);
      }
      throw Error('Expected lock dependency not observed');
    }
    const code = (e) => e.getResponse?.().code;
    await t.test(
      'users and sessions acquire row locks in ascending UUID order',
      async () => {
        for (const stage of ['users', 'auth_sessions']) {
          const f = await fixture();
          const ids =
            stage === 'users' ? [f.actor.id, f.member.id].sort() : f.ids;
          await blocker.query('BEGIN');
          await scan.query('BEGIN');
          await blocker.query(
            `SELECT id FROM ${stage} WHERE id=$1 FOR UPDATE`,
            [ids[1]],
          );
          const pending = check(adapter(scan), f.params);
          void pending.catch(() => {});
          try {
            await blocked(scan.pid, blocker.pid);
            await observer.query('BEGIN');
            await observer.query("SET LOCAL lock_timeout='80ms'");
            await assert.rejects(
              observer.query(`SELECT id FROM ${stage} WHERE id=$1 FOR UPDATE`, [
                ids[0],
              ]),
              (e) => e.code === '55P03',
            );
            await observer.query('ROLLBACK');
            await blocker.query('ROLLBACK');
            await pending;
          } finally {
            await observer.query('ROLLBACK');
            await blocker.query('ROLLBACK');
            await scan.query('ROLLBACK');
            await pending.catch(() => {});
          }
        }
      },
    );
    await t.test(
      'one statement locks all rows; invalid/missing/foreign sessions and role loss fail closed',
      async () => {
        const f = await fixture();
        let count = 0;
        await db.$transaction((tx) =>
          check(
            {
              $queryRaw: async (q) => {
                count++;
                return tx.$queryRaw(q);
              },
            },
            f.params,
          ),
        );
        assert.equal(count, 1);
        await assert.rejects(
          db.$transaction((tx) =>
            check(tx, { ...f.params, phoneSessionId: f.params.deskSessionId }),
          ),
          (e) => code(e) === 'CAMERA_GRANT_REVOKED',
        );
        await assert.rejects(
          db.$transaction((tx) =>
            check(tx, { ...f.params, phoneSessionId: randomUUID() }),
          ),
          (e) => code(e) === 'CAMERA_GRANT_REVOKED',
        );
        await db.authSession.update({
          where: { id: f.ids[1] },
          data: { userId: f.member.id },
        });
        await assert.rejects(
          db.$transaction((tx) => check(tx, f.params)),
          (e) => code(e) === 'CAMERA_GRANT_REVOKED',
        );
        await db.authSession.update({
          where: { id: f.ids[1] },
          data: { userId: f.actor.id },
        });
        await db.userRoleAssignment.deleteMany({
          where: { userId: f.actor.id },
        });
        await assert.rejects(
          db.$transaction((tx) => check(tx, f.params)),
          (e) => code(e) === 'AUTH_SESSION_INVALID',
        );
      },
    );
    await t.test(
      'users are fully locked before sessions or roles; a committed disable while waiting is seen',
      async () => {
        const f = await fixture();
        await blocker.query('BEGIN');
        await scan.query('BEGIN');
        await blocker.query('UPDATE users SET is_active=false WHERE id=$1', [
          f.actor.id,
        ]);
        const pending = check(adapter(scan), f.params);
        void pending.catch(() => {});
        try {
          await blocked(scan.pid, blocker.pid);
          await observer.query('BEGIN');
          await observer.query("SET LOCAL lock_timeout='500ms'");
          await observer.query(
            'SELECT id FROM auth_sessions WHERE id=ANY($1::uuid[]) FOR UPDATE',
            [f.ids],
          );
          await observer.query(
            'SELECT role_id FROM user_roles WHERE user_id=$1 FOR UPDATE',
            [f.actor.id],
          );
          await observer.query('ROLLBACK');
          await blocker.query('COMMIT');
          await assert.rejects(
            pending,
            (e) => code(e) === 'CAMERA_GRANT_REVOKED',
          );
        } finally {
          await observer.query('ROLLBACK');
          await blocker.query('ROLLBACK');
          await scan.query('ROLLBACK');
          await pending.catch(() => {});
        }
      },
    );
    await t.test(
      'sessions are fully locked before roles; deletion after snapshot while waiting is seen',
      async () => {
        const f = await fixture();
        await blocker.query('BEGIN');
        await scan.query('BEGIN');
        await blocker.query('DELETE FROM auth_sessions WHERE id=$1', [
          f.ids[0],
        ]);
        const pending = check(adapter(scan), f.params);
        void pending.catch(() => {});
        try {
          await blocked(scan.pid, blocker.pid);
          await observer.query('BEGIN');
          await observer.query("SET LOCAL lock_timeout='500ms'");
          await observer.query(
            'SELECT role_id FROM user_roles WHERE user_id=$1 FOR UPDATE',
            [f.actor.id],
          );
          await observer.query('ROLLBACK');
          await blocker.query('COMMIT');
          await assert.rejects(
            pending,
            (e) => code(e) === 'CAMERA_GRANT_REVOKED',
          );
        } finally {
          await observer.query('ROLLBACK');
          await blocker.query('ROLLBACK');
          await scan.query('ROLLBACK');
          await pending.catch(() => {});
        }
      },
    );
    await t.test(
      'role removal after snapshot while waiting is seen',
      async () => {
        const f = await fixture();
        await blocker.query('BEGIN');
        await scan.query('BEGIN');
        await blocker.query('DELETE FROM user_roles WHERE user_id=$1', [
          f.actor.id,
        ]);
        const pending = check(adapter(scan), f.params);
        void pending.catch(() => {});
        try {
          await blocked(scan.pid, blocker.pid);
          await blocker.query('COMMIT');
          await assert.rejects(
            pending,
            (e) => code(e) === 'AUTH_SESSION_INVALID',
          );
        } finally {
          await blocker.query('ROLLBACK');
          await scan.query('ROLLBACK');
          await pending.catch(() => {});
        }
      },
    );
    await t.test(
      'held user, member, session and role locks block mutation until COMMIT',
      async () => {
        const f = await fixture();
        await scan.query('BEGIN');
        await check(adapter(scan), f.params);
        const statements = [
          ['UPDATE users SET is_active=false WHERE id=$1', [f.actor.id]],
          ['UPDATE users SET is_active=false WHERE id=$1', [f.member.id]],
          ['DELETE FROM auth_sessions WHERE id=$1', [f.ids[1]]],
          ['DELETE FROM user_roles WHERE user_id=$1', [f.actor.id]],
        ];
        try {
          for (const [sql, values] of statements) {
            await observer.query('BEGIN');
            await observer.query("SET LOCAL lock_timeout='80ms'");
            await assert.rejects(
              observer.query(sql, values),
              (e) => e.code === '55P03',
            );
            await observer.query('ROLLBACK');
          }
        } finally {
          await observer.query('ROLLBACK');
          await scan.query('COMMIT');
        }
        await observer.query('BEGIN');
        await observer.query(statements[2][0], statements[2][1]);
        await observer.query('ROLLBACK');
      },
    );
    await t.test(
      'final invocation sees own transaction mutations and elapsed session expiry',
      async () => {
        for (const mode of ['disable', 'logout', 'role']) {
          const f = await fixture();
          await scan.query('BEGIN');
          try {
            await check(adapter(scan), f.params);
            if (mode === 'disable')
              await scan.query('UPDATE users SET is_active=false WHERE id=$1', [
                f.actor.id,
              ]);
            if (mode === 'logout')
              await scan.query('DELETE FROM auth_sessions WHERE id=$1', [
                f.ids[1],
              ]);
            if (mode === 'role')
              await scan.query('DELETE FROM user_roles WHERE user_id=$1', [
                f.actor.id,
              ]);
            await assert.rejects(
              check(adapter(scan), { ...f.params, now: new Date() }),
            );
          } finally {
            await scan.query('ROLLBACK');
          }
        }
        const f = await fixture();
        await db.authSession.updateMany({
          where: { userId: f.actor.id },
          data: { expiresAt: new Date(f.params.now.getTime() + 100) },
        });
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [
          f.actor.id,
        ]);
        await scan.query('BEGIN');
        const pending = check(adapter(scan), f.params);
        void pending.catch(() => {});
        try {
          await blocked(scan.pid, blocker.pid);
          await delay(150);
          await blocker.query('ROLLBACK');
          await assert.rejects(
            pending,
            (e) => code(e) === 'CAMERA_GRANT_REVOKED',
          );
        } finally {
          await blocker.query('ROLLBACK');
          await scan.query('ROLLBACK');
          await pending.catch(() => {});
        }
      },
    );
  },
);
