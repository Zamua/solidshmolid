import { describe, expect, it } from 'vitest';
import { METHODS } from '../domain/pods/methods.js';
import type { Pod } from '../app/pods/pod.js';
import {
  BadRequest, Conflict, Forbidden, InsufficientStorage, MethodNotAllowed, NotAcceptable, NotFound, PayloadTooLarge,
  PodError, PreconditionFailed, RangeNotSatisfiable, RequestTimeout, StorageUnavailable, Unauthenticated, Unprocessable,
  UnsupportedMediaType,
} from '../app/shared/errors.js';
import { handleSolid } from '../runtime/http/solid.js';
import { ALICE, BASE, newPod } from './support/fakes.js';

const alice = { webid: ALICE };

async function send(pod: Awaited<ReturnType<typeof newPod>>['pod'], method: string, path: string, init: RequestInit = {}) {
  return handleSolid(pod, new Request(`${BASE}${path}`, { method, ...init }), alice);
}

describe('Allow', () => {
  it('names the same methods on OPTIONS and on every 405', async () => {
    const { pod } = await newPod();
    await send(pod, 'PUT', '/c/');
    await send(pod, 'PUT', '/a.txt', { body: 'x', headers: { 'Content-Type': 'text/plain' } });
    for (const path of ['/', '/c/', '/a.txt']) {
      const allow = (await send(pod, 'OPTIONS', path)).headers.get('Allow')!;
      for (const method of METHODS.filter((m) => !allow.split(', ').includes(m))) {
        const res = await send(pod, method, path, { headers: { 'Content-Type': 'text/n3' } });
        expect([path, method, res.status]).toEqual([path, method, 405]);
        expect(res.headers.get('Allow')).toBe(allow);
      }
    }
  });

  it('never offers DELETE on the root', async () => {
    const { pod } = await newPod();
    for (const method of ['OPTIONS', 'GET', 'PATCH']) {
      expect((await send(pod, method, '/', { headers: { 'Content-Type': 'text/n3' } })).headers.get('Allow')).not.toContain('DELETE');
    }
  });
});

describe('the storage description', () => {
  const LINK = `<${BASE}/.well-known/solid>; rel="http://www.w3.org/ns/solid/terms#storageDescription"`;

  it('is linked from every GET, HEAD and OPTIONS answer', async () => {
    const { pod } = await newPod();
    await send(pod, 'PUT', '/c/a.txt', { body: 'x', headers: { 'Content-Type': 'text/plain' } });
    for (const path of ['/', '/c/', '/c/a.txt', '/.acl', '/.well-known/solid']) {
      for (const method of ['GET', 'HEAD', 'OPTIONS']) {
        const res = await send(pod, method, path);
        expect([path, method, res.headers.get('Link')?.includes(LINK)]).toEqual([path, method, true]);
      }
    }
  });

  it('says the root is a storage, to anyone, in each RDF type', async () => {
    const { pod } = await newPod();
    const get = (accept?: string) => handleSolid(pod, new Request(`${BASE}/.well-known/solid`, { headers: accept ? { Accept: accept } : {} }), { webid: null });
    const turtle = await get();
    expect([turtle.status, turtle.headers.get('Content-Type')]).toEqual([200, 'text/turtle']);
    const triples = await get('application/n-triples');
    expect((await triples.text()).trim()).toBe(`<${BASE}/> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://www.w3.org/ns/pim/space#Storage> .`);
    expect(JSON.stringify(await (await get('application/ld+json')).json())).toContain('http://www.w3.org/ns/pim/space#Storage');
    expect((await get('image/png')).status).toBe(406);
    const head = await handleSolid(pod, new Request(`${BASE}/.well-known/solid`, { method: 'HEAD' }), { webid: null });
    expect([head.status, await head.text(), Number(head.headers.get('Content-Length')) > 0]).toEqual([200, '', true]);
  });

  it('is written by the server alone, and keeps its name', async () => {
    const { pod, files } = await newPod();
    for (const method of ['PUT', 'POST', 'PATCH', 'DELETE']) {
      const res = await send(pod, method, '/.well-known/solid', { body: 'x', headers: { 'Content-Type': 'text/turtle' } });
      expect([method, res.status, res.headers.get('Allow')]).toEqual([method, 405, 'OPTIONS, HEAD, GET']);
    }
    await send(pod, 'PUT', '/.well-known/', {});
    const posted = await send(pod, 'POST', '/.well-known/', { body: 'x', headers: { 'Content-Type': 'text/plain', Slug: 'solid' } });
    expect(posted.status).toBe(201);
    expect(posted.headers.get('Location')).not.toBe(`${BASE}/.well-known/solid`);
    expect([...files.files.keys()].some((f) => f === '.well-known/solid')).toBe(false);
  });
});

describe('caching', () => {
  it('keeps what the public cannot read out of shared caches, and leaves public documents alone', async () => {
    const { pod } = await newPod();
    await send(pod, 'PUT', '/a.txt', { body: 'hello', headers: { 'Content-Type': 'text/plain' } });
    expect((await send(pod, 'GET', '/a.txt')).headers.get('Cache-Control')).toBe('private, no-cache');
    const card = await send(pod, 'GET', '/profile/card');
    expect(card.status).toBe(200);
    expect(card.headers.get('Cache-Control')).toBeNull();
  });
});

describe('ranges', () => {
  it('answers a satisfiable range with 206 and its Content-Range, and any other with 416 and the size', async () => {
    const { pod } = await newPod();
    await send(pod, 'PUT', '/a.txt', { body: 'hello', headers: { 'Content-Type': 'text/plain' } });
    const part = await send(pod, 'GET', '/a.txt', { headers: { Range: 'bytes=1-2' } });
    expect([part.status, part.headers.get('Content-Range'), await part.text()]).toEqual([206, 'bytes 1-2/5', 'el']);
    const past = await send(pod, 'GET', '/a.txt', { headers: { Range: 'bytes=9-' } });
    expect([past.status, past.headers.get('Content-Range')]).toEqual([416, 'bytes */5']);
  });
});

describe('signing in', () => {
  it('asks an anonymous caller for a DPoP-bound token', async () => {
    const { pod } = await newPod();
    await send(pod, 'PUT', '/a.txt', { body: 'hello', headers: { 'Content-Type': 'text/plain' } });
    const res = await handleSolid(pod, new Request(`${BASE}/a.txt`), { webid: null });
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toMatch(/^DPoP /u);
  });
});

describe('CORS', () => {
  it('names the calling origin and allows credentials only then', async () => {
    const { pod } = await newPod();
    const from = await send(pod, 'GET', '/', { headers: { Origin: 'https://app.example' } });
    expect(from.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example');
    expect(from.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    const bare = await send(pod, 'GET', '/');
    expect(bare.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(bare.headers.get('Access-Control-Allow-Credentials')).toBeNull();
  });
});

describe('outcomes', () => {
  const failing = (e: unknown) => ({ read: async () => { throw e; } }) as unknown as Pod;
  const statusOf = async (e: unknown) => handleSolid(failing(e), new Request(`${BASE}/a.txt`), alice);
  const CASES: [PodError, number][] = [
    [new BadRequest('x'), 400], [new Unauthenticated('x'), 401], [new Forbidden('x'), 403], [new NotFound('x'), 404],
    [new MethodNotAllowed('x', ['GET']), 405], [new NotAcceptable('x'), 406], [new RequestTimeout('x'), 408],
    [new Conflict('x'), 409], [new PreconditionFailed('x'), 412], [new PayloadTooLarge('x'), 413],
    [new UnsupportedMediaType('x'), 415], [new RangeNotSatisfiable(5), 416], [new Unprocessable('x'), 422],
    [new StorageUnavailable('x'), 503], [new InsufficientStorage('x'), 507],
  ];

  it('maps each refusal to its status', async () => {
    for (const [e, status] of CASES) expect([e.name, (await statusOf(e)).status]).toEqual([e.name, status]);
  });

  it('says when to retry storage that asked for a pause, and hides anything unexpected', async () => {
    expect((await statusOf(new StorageUnavailable('x', 30))).headers.get('Retry-After')).toBe('30');
    expect((await statusOf(new StorageUnavailable('x'))).headers.get('Retry-After')).toBeNull();
    const bug = await statusOf(new Error('secret detail'));
    expect([bug.status, await bug.text()]).toEqual([500, 'internal error\n']);
  });
});
