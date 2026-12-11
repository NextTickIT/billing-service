// Scratch: run the e2e scenarios of test/e2e/run.ts against a local (non-Docker)
// Postgres on 127.0.0.1:55432. argv[2]: name filter; argv[3]: kinds (e,h,m).
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';

import { buildApp } from '@/app.js';
import { loadConfig } from '@/config.js';
import { runMigrations } from '@/infra/migrator.js';
import { scenarios } from '@/modules/auth/test/routes.e2e.js';
import { effectScenarios } from '@/modules/charge/test/pipeline.e2e.js';
import { edgeScenarios } from '../test/e2e/edge.e2e.js';
import { migrationGuardScenarios } from '../test/e2e/migration.e2e.js';

const PSQL = '/nix/store/0mygjlbcn7lhq0zvz7jvyqmzv2nvj7s6-postgresql-17.12/bin/psql';
const DB = { host: '127.0.0.1', port: 55432, user: 'postgres', password: 'postgres' };
const psql = (database: string, sql: string): string =>
  execFileSync(PSQL, ['-h', DB.host, '-p', String(DB.port), '-U', DB.user, '-d', database,
    '-v', 'ON_ERROR_STOP=1', '-tAc', sql], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: DB.password } });
const dbConfig = (database: string) => ({ ...DB, database, ssl: false }) as never;
const setEnv = (database: string) => {
  process.env['HOST'] = DB.host;
  process.env['PORT'] = '0';
  process.env['DB_HOST'] = DB.host;
  process.env['DB_PORT'] = String(DB.port);
  process.env['DB_USER'] = DB.user;
  process.env['DB_PASSWORD'] = DB.password;
  process.env['DB_NAME'] = database;
  process.env['ADMIN_TOKEN'] = 'e2e-admin-token';
  process.env['SESSION_TTL_SECONDS'] = '3600';
  process.env['W4P_SECRET_KEY'] = 'e2e-w4p-secret';
};

const filter = process.argv[2] ?? '';
const kinds = process.argv[3] ?? 'ehm';
let failed = 0;
const each = async (name: string, body: (database: string) => Promise<void>) => {
  if (!name.includes(filter)) return;
  const database = `test_l_${randomUUID().replace(/-/g, '')}`;
  psql('postgres', `CREATE DATABASE ${database}`);
  try {
    await body(database);
    console.log(`  ok ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}\n${String(error instanceof Error ? error.message : error)}`);
  } finally {
    psql('postgres', `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  }
};
const query = (database: string) => (sql: string) => { try { return Promise.resolve(psql(database, sql)); } catch (e) { return Promise.reject(e instanceof Error ? e : new Error(String(e))); } };

if (kinds.includes('h')) {
  for (const scenario of [...scenarios, ...edgeScenarios]) {
    await each(scenario.name, async (database) => {
      await Effect.runPromise(runMigrations(dbConfig(database)));
      setEnv(database);
      const app = await buildApp();
      try {
        const baseUrl = await app.listen({ host: DB.host, port: 0 });
        await scenario.run({ baseUrl, query: query(database) });
      } finally {
        await app.close();
      }
    });
  }
}
if (kinds.includes('e')) {
  for (const scenario of effectScenarios) {
    await each(scenario.name, async (database) => {
      await Effect.runPromise(runMigrations(dbConfig(database)));
      setEnv(database);
      await query(database)(`UPDATE sinks SET enabled = true WHERE kind = 0`);
      await scenario.run({ config: loadConfig(), query: query(database) });
    });
  }
}
if (kinds.includes('m')) {
  for (const scenario of migrationGuardScenarios) {
    await each(scenario.name, (database) =>
      scenario.run({ dbConfig: dbConfig(database), psql: (sql: string) => psql(database, sql), query: query(database) }),
    );
  }
}
console.log(failed === 0 ? 'ALL OK' : `${String(failed)} FAILED`);
process.exit(failed === 0 ? 0 : 1);
