import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPrismaClient } from '@gym/database';
import {
  createDisposableLocalPostgresDryRunDataSource,
  createFixtureDryRunDataSource,
  runFaceMigrationDryRunAudit,
  type DryRunMemberCandidateRecord,
} from '../modules/face-recognition/migration/face-migration-dry-run.service';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(
      [
        'Usage:',
        '  node dist/scripts/face-migration-dry-run.js --fixture <path-to-json>',
        '  node dist/scripts/face-migration-dry-run.js --local-db',
        '',
        'Strictly read-only P3 dry-run audit. Never writes, never fetches remote URLs, never infers consent,',
        'and refuses non-localhost DATABASE_URLs or --apply in P3.',
      ].join('\n'),
    );
    return;
  }

  if (args.includes('--apply')) {
    throw new Error(
      '--apply is forbidden in P3: migration/backfill apply is gated on P4/P8 consent, private bucket, and calibrated AI runtime.',
    );
  }

  const fixtureIdx = args.indexOf('--fixture');
  if (fixtureIdx !== -1) {
    const rawPath = args[fixtureIdx + 1];
    if (!rawPath) {
      throw new Error('--fixture requires a JSON file path.');
    }
    const parsed = JSON.parse(
      readFileSync(resolve(rawPath), 'utf8'),
    ) as DryRunMemberCandidateRecord[];
    const report = await runFaceMigrationDryRunAudit({
      dataSource: createFixtureDryRunDataSource(parsed),
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (args.includes('--local-db')) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error(
        'DATABASE_URL pointing to disposable 127.0.0.1/localhost PostgreSQL is required with --local-db.',
      );
    }
    const db = createPrismaClient(url);
    try {
      const report = await runFaceMigrationDryRunAudit({
        dataSource: createDisposableLocalPostgresDryRunDataSource(db, url),
      });
      console.log(JSON.stringify(report, null, 2));
    } finally {
      await db.$disconnect();
    }
    return;
  }

  throw new Error('Specify either --fixture <json-path> or --local-db.');
}

void main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : 'Face migration dry-run failed.',
  );
  process.exitCode = 1;
});
