import { describe, expect, it } from 'vitest';
import { Sealer } from '../runtime/adapters/sealing.js';
import { SqlAccountPods } from '../runtime/adapters/sqlAccountPods.js';
import { SqlDirectory } from '../runtime/adapters/sqlDirectory.js';
import { sqlRunner } from './support/fakes.js';

// Schemas grow by adding columns to tables made before them. Each case builds
// a table the way an older release did, keeps a row in it, then opens it with
// today's adapter and reads the row back.

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));
const noEndings = { revoke: async () => {}, forget: () => {}, wipe: async () => {} };
const accountOver = (sql: ReturnType<typeof sqlRunner>) => new SqlAccountPods(sql, new Sealer(KEY), (fn) => fn(), noEndings, () => 1_000_000);

describe('an account kept by an older release', () => {
  it('reads a pending link from before provider and new_pod as no provider, so it cannot complete', async () => {
    const sql = sqlRunner();
    sql.exec('CREATE TABLE link_pending(nonce TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires INTEGER NOT NULL)');
    sql.exec("INSERT INTO link_pending VALUES ('n1', 'v1', 2000)");
    const account = accountOver(sql);
    expect(await account.takeLinkPending('n1')).toEqual({ verifier: 'v1', provider: '', newPod: false });
    expect(await account.takeLinkPending('n1')).toBeNull();
  });

  it('reads a link from before grant_lost as a working grant', async () => {
    const sql = sqlRunner();
    sql.exec('CREATE TABLE owner(id INTEGER PRIMARY KEY CHECK (id = 1), account_key TEXT NOT NULL, webid TEXT NOT NULL, created TEXT NOT NULL)');
    sql.exec('CREATE TABLE storage_link(link_id TEXT PRIMARY KEY, provider TEXT NOT NULL, account TEXT NOT NULL, refresh TEXT NOT NULL, created TEXT NOT NULL)');
    sql.exec("INSERT INTO owner VALUES (1, 'k1', 'https://k3x9fqm7.pods.example/profile/card#me', '2026-01-01')");
    sql.exec("INSERT INTO storage_link VALUES ('l1', 'dropbox', 'dbid:1', 'sealed', '2026-01-01')");
    expect((await accountOver(sql).load())!.links).toEqual([{ linkId: 'l1', provider: 'dropbox', account: 'dbid:1', grantLost: false }]);
  });

  it('opens the same tables again without change', async () => {
    const sql = sqlRunner();
    await accountOver(sql).rememberLinkPending('n1', { verifier: 'v1', provider: 'dropbox', newPod: true });
    expect(await accountOver(sql).takeLinkPending('n1')).toEqual({ verifier: 'v1', provider: 'dropbox', newPod: true });
  });
});

describe('a directory kept by an older release', () => {
  it('serves a client registered before signed_in, and keeps it once someone signs in through it', () => {
    const sql = sqlRunner();
    sql.exec('CREATE TABLE client(id TEXT PRIMARY KEY, doc TEXT NOT NULL, created INTEGER NOT NULL)');
    sql.exec(`INSERT INTO client VALUES ('reg_old', '{"client_id":"reg_old"}', 1)`);
    let now = 1_000;
    const d = new SqlDirectory(sql, () => now++, () => `k${now}`, undefined, 1);
    expect(d.registeredClient('reg_old')).toEqual({ client_id: 'reg_old' });
    d.clientSignedIn('reg_old');
    d.registerClient({ redirect_uris: ['https://a.example/cb'] });
    d.registerClient({ redirect_uris: ['https://b.example/cb'] });
    expect(d.registeredClient('reg_old')).not.toBeNull();
  });

  it('counts a client from before signed_in as unused until someone signs in through it', () => {
    const sql = sqlRunner();
    sql.exec('CREATE TABLE client(id TEXT PRIMARY KEY, doc TEXT NOT NULL, created INTEGER NOT NULL)');
    sql.exec(`INSERT INTO client VALUES ('reg_old', '{"client_id":"reg_old"}', 1)`);
    let now = 1_000;
    const d = new SqlDirectory(sql, () => now++, () => `k${now}`, undefined, 1);
    d.registerClient({ redirect_uris: ['https://a.example/cb'] });
    expect(d.registeredClient('reg_old')).toBeNull();
  });
});
