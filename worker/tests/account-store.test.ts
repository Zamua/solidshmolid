import { describe, expect, it } from 'vitest';
import type { AccountState } from '../app/accounts/ports.js';
import { StorageUnavailable } from '../app/shared/errors.js';
import { GrantRefused } from '../app/storage/ports.js';
import { RpcAccounts } from '../runtime/adapters/accountRpc.js';
import { LinkTokens } from '../runtime/adapters/linkTokens.js';
import { ProofLedger } from '../runtime/adapters/proofLedger.js';
import { Sealer, keyList } from '../runtime/adapters/sealing.js';
import { SqlAccountPods } from '../runtime/adapters/sqlAccountPods.js';
import { isBlank } from '../runtime/adapters/sql.js';
import { SqlPlacement } from '../runtime/adapters/sqlPlacement.js';
import type { Env } from '../runtime/env.js';
import { sqlRunner } from './support/fakes.js';

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));

const STATE: AccountState = {
  key: 'k1',
  webid: 'https://k3x9fqm7.pods.example/profile/card#me',
  pods: [{ podId: 'k3x9fqm7', linkId: null, folder: 'k3x9fqm7' }],
  links: [],
};

function store(nowMs = () => 100_000) {
  const sql = sqlRunner();
  const atomically = <T>(fn: () => T): T => {
    sql.db.exec('BEGIN');
    try {
      const out = fn();
      sql.db.exec('COMMIT');
      return out;
    } catch (e) {
      sql.db.exec('ROLLBACK');
      throw e;
    }
  };
  const ended = { revoked: [] as string[], forgotten: [] as string[], wiped: 0 };
  const endings = {
    revoke: async (linkId: string) => void ended.revoked.push(linkId),
    forget: (linkId: string) => void ended.forgotten.push(linkId),
    wipe: async () => void ended.wiped++,
  };
  return { sql, ended, account: new SqlAccountPods(sql, new Sealer(KEY), atomically, endings, nowMs) };
}

describe("an account's pods", () => {
  it('keeps the first account created', async () => {
    const { account } = store();
    expect(await account.load()).toBeNull();
    expect(await account.create(STATE)).toEqual(STATE);
    expect(await account.create({ ...STATE, webid: 'https://other.example/#me', pods: [] })).toEqual(STATE);
  });

  it('adds pods in order', async () => {
    const { account } = store();
    await account.create(STATE);
    await account.addPod({ podId: 'p2', linkId: null, folder: 'p2' });
    expect((await account.load())!.pods.map((p) => p.podId)).toEqual(['k3x9fqm7', 'p2']);
    await expect(account.addPod({ podId: 'p2', linkId: null, folder: 'p2' })).rejects.toThrow();
  });

  it('puts a new pod last, also after earlier pods were removed', async () => {
    const { account } = store();
    await account.create(STATE);
    for (const podId of ['p2', 'p3', 'p4']) await account.addPod({ podId, linkId: null, folder: podId });
    await account.removePod('p2');
    await account.removePod('p3');
    await account.addPod({ podId: 'p5', linkId: null, folder: 'p5' });
    expect((await account.load())!.pods.map((p) => p.podId)).toEqual(['k3x9fqm7', 'p4', 'p5']);
  });

  it('records where pods live', async () => {
    const { account } = store();
    await account.create(STATE);
    await account.addLink({ linkId: 'l1', provider: 'dropbox', account: 'dbid:1', grantLost: false }, 'refresh-1');
    await account.placePod('k3x9fqm7', 'l1');
    const state = (await account.load())!;
    expect(state.links).toEqual([{ linkId: 'l1', provider: 'dropbox', account: 'dbid:1', grantLost: false }]);
    expect(state.pods[0]!.linkId).toBe('l1');
  });

  it('keeps refresh tokens sealed, bound to their account and link', async () => {
    const { sql, account } = store();
    await account.create(STATE);
    await account.addLink({ linkId: 'l1', provider: 'dropbox', account: 'dbid:1', grantLost: false }, 'secret-refresh');
    const raw = sql.db.prepare('SELECT refresh FROM storage_link').get() as { refresh: string };
    expect(raw.refresh).not.toContain('secret-refresh');
    expect(await account.grant('l1')).toEqual({ provider: 'dropbox', refreshToken: 'secret-refresh' });
    sql.db.prepare("UPDATE storage_link SET link_id = 'l2'").run();
    await expect(account.grant('l2')).rejects.toThrow();
    expect(await account.grant('nope')).toBeNull();
  });

  it('lets a pending link be taken once, before it expires', async () => {
    let now = 100_000;
    const { account } = store(() => now);
    await account.create(STATE);
    await account.rememberLinkPending('n1', { verifier: 'v', provider: 'google-drive', newPod: true });
    now += 1000;
    expect(await account.takeLinkPending('n1')).toEqual({ verifier: 'v', provider: 'google-drive', newPod: true });
    expect(await account.takeLinkPending('n1')).toBeNull();
    await account.rememberLinkPending('n2', { verifier: 'v', provider: 'dropbox', newPod: false });
    now += 16 * 60 * 1000;
    expect(await account.takeLinkPending('n2')).toBeNull();
  });
});

describe('ending things', () => {
  it('lets a deletion request be answered once, before it expires', async () => {
    let now = 100_000;
    const { account } = store(() => now);
    await account.create(STATE);
    await account.rememberDeletion('t1', { podId: 'p2', sentence: 'yes, delete my data in Dropbox' });
    expect(await account.takeDeletion('t1')).toEqual({ podId: 'p2', sentence: 'yes, delete my data in Dropbox' });
    expect(await account.takeDeletion('t1')).toBeNull();
    await account.rememberDeletion('t2', { podId: null, sentence: 's' });
    now += 11 * 60 * 1000;
    expect(await account.takeDeletion('t2')).toBeNull();
  });

  it('gives a link up with its provider before forgetting it', async () => {
    const { account, ended } = store();
    await account.create(STATE);
    await account.addLink({ linkId: 'l1', provider: 'dropbox', account: 'dbid:1', grantLost: false }, 'r1');
    await account.removeLink('l1');
    expect(ended.revoked).toEqual(['l1']);
    expect((await account.load())!.links).toEqual([]);
  });

  it('gives every link up, then wipes, when the account is erased', async () => {
    const { account, ended } = store();
    await account.create(STATE);
    await account.addLink({ linkId: 'l1', provider: 'dropbox', account: 'a', grantLost: false }, 'r1');
    await account.addLink({ linkId: 'l2', provider: 'dropbox', account: 'b', grantLost: false }, 'r2');
    await account.removePod('k3x9fqm7');
    expect((await account.load())!.pods).toEqual([]);
    await account.erase();
    expect(ended.revoked.sort()).toEqual(['l1', 'l2']);
    expect(ended.wiped).toBe(1);
  });
});

describe('a link whose grant stopped working', () => {
  it('is marked, and comes back with a new grant under the same id', async () => {
    const { sql, account, ended } = store();
    await account.create(STATE);
    await account.addLink({ linkId: 'l1', provider: 'dropbox', account: 'dbid:1', grantLost: false }, 'r1');
    await account.placePod('k3x9fqm7', 'l1');
    account.markGrantLost('l1');
    expect((await account.load())!.links[0]!.grantLost).toBe(true);
    await account.renewLink('l1', 'renewed-refresh');
    const state = (await account.load())!;
    expect(state.links).toEqual([{ linkId: 'l1', provider: 'dropbox', account: 'dbid:1', grantLost: false }]);
    expect(state.pods[0]!.linkId).toBe('l1');
    expect(await account.grant('l1')).toEqual({ provider: 'dropbox', refreshToken: 'renewed-refresh' });
    expect(ended.forgotten).toEqual(['l1']);
    expect(JSON.stringify(sql.db.prepare('SELECT refresh FROM storage_link').all())).not.toContain('renewed-refresh');
  });

  it('keeps the provider grant another link of the same storage account lives on', async () => {
    const { account, ended } = store();
    await account.create(STATE);
    await account.addLink({ linkId: 'l1', provider: 'google-drive', account: 'perm1', grantLost: false }, 'r1');
    await account.addLink({ linkId: 'l2', provider: 'google-drive', account: 'perm1', grantLost: false }, 'r2');
    await account.addLink({ linkId: 'l3', provider: 'dropbox', account: 'perm1', grantLost: false }, 'r3');
    await account.removeLink('l2');
    expect(ended.revoked).toEqual([]);
    await account.removeLink('l1');
    await account.removeLink('l3');
    expect(ended.revoked).toEqual(['l1', 'l3']);
    expect((await account.load())!.links).toEqual([]);
  });
});

describe('replacing the sealing key', () => {
  const NEW_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => 255 - i)));

  it('opens what a replaced key sealed and seals it again under the current one', async () => {
    const { sql, account } = store();
    await account.create(STATE);
    await account.addLink({ linkId: 'l1', provider: 'dropbox', account: 'dbid:1', grantLost: false }, 'r1');
    const before = (sql.db.prepare('SELECT refresh FROM storage_link').get() as { refresh: string }).refresh;
    const noop = { revoke: async () => {}, forget: () => {}, wipe: async () => {} };
    const rotating = new SqlAccountPods(sql, new Sealer(NEW_KEY, [KEY]), (fn) => fn(), noop);
    expect(await rotating.grant('l1')).toEqual({ provider: 'dropbox', refreshToken: 'r1' });
    const after = (sql.db.prepare('SELECT refresh FROM storage_link').get() as { refresh: string }).refresh;
    expect(after).not.toBe(before);
    // The old key is no longer needed for it.
    expect(await new SqlAccountPods(sql, new Sealer(NEW_KEY), (fn) => fn(), noop).grant('l1')).toEqual({ provider: 'dropbox', refreshToken: 'r1' });
  });

  it('leaves a token sealed under the current key as it is', async () => {
    const { sql, account } = store();
    await account.create(STATE);
    await account.addLink({ linkId: 'l1', provider: 'dropbox', account: 'dbid:1', grantLost: false }, 'r1');
    const before = (sql.db.prepare('SELECT refresh FROM storage_link').get() as { refresh: string }).refresh;
    await account.grant('l1');
    expect((sql.db.prepare('SELECT refresh FROM storage_link').get() as { refresh: string }).refresh).toBe(before);
  });

  it('does not open under a key that sealed nothing here, old keys or not', async () => {
    const sealed = await new Sealer(KEY).seal('secret', 'rec');
    await expect(new Sealer(NEW_KEY).open(sealed, 'rec')).rejects.toThrow();
    await expect(new Sealer(NEW_KEY, [NEW_KEY]).open(sealed, 'rec')).rejects.toThrow();
    await expect(new Sealer(NEW_KEY, [KEY]).open(sealed, 'other')).rejects.toThrow();
    expect(await new Sealer(NEW_KEY, [KEY]).unseal(sealed, 'rec')).toEqual({ plain: 'secret', current: false });
    await expect(new Sealer(NEW_KEY, [btoa('short')]).open(sealed, 'rec')).rejects.toThrow(/TOKEN_KEY_OLD/u);
    expect(keyList(' a, b\nc ,')).toEqual(['a', 'b', 'c']);
    expect(keyList(undefined)).toEqual([]);
  });
});

describe('link access tokens', () => {
  const grant = async (linkId: string) => (linkId === 'l1' ? { provider: 'dropbox', refreshToken: 'r1' } : null);

  it('mints once and shares the token until shortly before it expires', async () => {
    let now = 0;
    let minted = 0;
    const tokens = new LinkTokens(grant, { dropbox: { refresh: async () => ({ token: `a${++minted}`, expiresAt: now + 4 * 3600_000 }), revoke: async () => {} } }, () => now);
    const [a, b] = await Promise.all([tokens.accessToken('l1', false), tokens.accessToken('l1', false)]);
    expect([a.token, b.token, minted]).toEqual(['a1', 'a1', 1]);
    now += 4 * 3600_000 - 30_000;
    expect((await tokens.accessToken('l1', false)).token).toBe('a2');
    expect((await tokens.accessToken('l1', true)).token).toBe('a3');
  });

  it('reports a refused or missing link as unavailable storage, and retries later', async () => {
    let fail = true;
    const tokens = new LinkTokens(grant, {
      dropbox: {
        refresh: async () => {
          if (fail) throw new Error('invalid_grant');
          return { token: 'ok', expiresAt: Number.MAX_SAFE_INTEGER };
        },
        revoke: async () => {},
      },
    });
    await expect(tokens.accessToken('l1', false)).rejects.toThrow(StorageUnavailable);
    await expect(tokens.accessToken('l9', false)).rejects.toThrow(StorageUnavailable);
    fail = false;
    expect((await tokens.accessToken('l1', false)).token).toBe('ok');
  });

  it('reports a grant the provider dropped as lost, and a provider that is only failing as not', async () => {
    const lost: string[] = [];
    let failure: Error = new GrantRefused('Dropbox: down', false);
    const tokens = new LinkTokens(grant, { dropbox: { refresh: async () => Promise.reject(failure), revoke: async () => {} } }, undefined, (linkId) => void lost.push(linkId));
    await expect(tokens.accessToken('l1', false)).rejects.toThrow(StorageUnavailable);
    expect(lost).toEqual([]);
    failure = new GrantRefused('Dropbox: invalid_grant', true);
    await expect(tokens.accessToken('l1', false)).rejects.toThrow(/connect the storage again/u);
    expect(lost).toEqual(['l1']);
  });

  it('reports a grant that no longer opens as lost, and still lets its link go', async () => {
    const lost: string[] = [];
    const unreadable = async (): Promise<never> => Promise.reject(new Error('The operation failed'));
    const tokens = new LinkTokens(unreadable, { dropbox: { refresh: async () => ({ token: 'ok', expiresAt: 0 }), revoke: async () => {} } }, undefined, (linkId) => void lost.push(linkId));
    await expect(tokens.accessToken('l1', false)).rejects.toThrow(StorageUnavailable);
    expect(lost).toEqual(['l1']);
    await expect(tokens.revoke('l1')).resolves.toBeUndefined();
  });

  it('forgets the token of a replaced grant', async () => {
    let minted = 0;
    const tokens = new LinkTokens(grant, { dropbox: { refresh: async () => ({ token: `a${++minted}`, expiresAt: Number.MAX_SAFE_INTEGER }), revoke: async () => {} } });
    expect((await tokens.accessToken('l1', false)).token).toBe('a1');
    tokens.forget('l1');
    expect((await tokens.accessToken('l1', false)).token).toBe('a2');
  });

  it('gives a grant up even when the provider refuses, so the link can still go', async () => {
    const revoked: string[] = [];
    const tokens = new LinkTokens(grant, {
      dropbox: {
        refresh: async () => ({ token: 'ok', expiresAt: Number.MAX_SAFE_INTEGER }),
        revoke: async (r) => {
          revoked.push(r);
          throw new Error('down');
        },
      },
    });
    await expect(tokens.revoke('l1')).resolves.toBeUndefined();
    await expect(tokens.revoke('l9')).resolves.toBeUndefined();
    expect(revoked).toEqual(['r1']);
  });
});

describe('a pod placement', () => {
  it('reads back each state it stores', () => {
    const placement = new SqlPlacement(sqlRunner());
    const target = { accountKey: 'k1', linkId: 'l1', provider: 'dropbox', folder: 'k3x9fqm7' };
    expect(placement.current()).toEqual({ state: 'unplaced' });
    for (const state of [{ state: 'placing', target }, { state: 'placed', target, cursor: 'c1' }, { state: 'unplaced' }] as const) {
      placement.save(state);
      expect(placement.current()).toEqual(state);
    }
  });
});

describe('objects nobody created', () => {
  it('read as blank until something is stored, and reading them stores nothing', () => {
    const sql = sqlRunner();
    expect(isBlank(sql)).toBe(true);
    expect(isBlank(sql)).toBe(true);
    new ProofLedger(sql);
    expect(isBlank(sql)).toBe(false);
  });

  it('are not accounts: an unknown key is looked up without calling the account', async () => {
    const calls: string[] = [];
    const stub = new Proxy({} as Record<string, unknown>, {
      get: (_, name) => async () => {
        calls.push(String(name));
        return name === 'exists' ? false : null;
      },
    });
    const env = { ACCOUNT: { idFromName: (n: string) => n, get: () => stub } } as unknown as Env;
    expect(await new RpcAccounts(env).byKey('0123456789abcdef0123456789abcdef')).toBeNull();
    expect(calls).toEqual(['exists']);
  });
});
