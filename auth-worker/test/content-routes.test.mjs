import { registerHooks } from 'node:module';
import { readFile, readdir } from 'node:fs/promises';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('./') && context.parentURL?.includes('/auth-worker/src/')) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { default: worker } = await import('../src/index.ts');
const { prepareUpload } = await import('../src/content.ts');
const keyPair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const privateKey = Buffer.from(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)).toString('base64');

const makeEnvironment = (allowed) => ({
  DB: {
    prepare(query) {
      return {
        bind() { return this; },
        async first() {
          if (query.includes('FROM sessions s')) {
            return { id: 'editor', email: 'editor@example.test', role: 'editor', active: 1 };
          }
          if (query.includes('FROM lab_editors')) return allowed ? { allowed: 1 } : null;
          throw new Error(`Unexpected database query: ${query}`);
        },
      };
    },
  },
  EMAIL: { async send() {} },
  GITHUB_APP_ID: '123',
  GITHUB_INSTALLATION_ID: '456',
  GITHUB_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${privateKey}\n-----END PRIVATE KEY-----`,
  GITHUB_OWNER: 'example',
  GITHUB_REPO: 'example',
  GITHUB_BRANCH: 'main',
  EMAIL_FROM: 'editor@example.test',
});

const request = (method, body) => new Request('https://auth.example.test/api/labs/test-lab', {
  method,
  headers: {
    Origin: 'https://ualbanychem.org',
    Cookie: 'ualbanychem_editor_session=test-session',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify(body),
});

test('sign-in sessions honor the remembered option and expire', async (t) => {
  const migration = await readFile(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8');
  for (const [label, remember, lifetime, maxAge] of [
    ['remembered', true, 30 * 24 * 60 * 60, true],
    ['ordinary', false, 12 * 60 * 60, false],
    ['non-boolean remember value', 'true', 12 * 60 * 60, false],
  ]) {
    await t.test(label, async () => {
      const db = new DatabaseSync(':memory:');
      try {
        db.exec(migration);
        const now = Math.floor(Date.now() / 1000);
        const code = '123456';
        const pepper = 'test-only-pepper';
        const codeHash = createHmac('sha256', pepper).update(`admin:${code}`).digest('hex');
        db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?)').run('admin', 'admin@example.test', 'admin', 1, now);
        db.prepare('INSERT INTO email_codes VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          'challenge', 'admin', codeHash, now + 600, 0, null, now,
        );
        const env = {
          OTP_PEPPER: pepper,
          DB: {
            prepare(query) {
              const statement = db.prepare(query);
              let values = [];
              return {
                bind(...args) { values = args; return this; },
                async first() { return statement.get(...values) ?? null; },
                async all() { return { results: statement.all(...values) }; },
                async run() { return { meta: { changes: statement.run(...values).changes } }; },
              };
            },
          },
        };
        const headers = { Origin: 'https://ualbanychem.org', 'Content-Type': 'application/json' };
        const verify = await worker.fetch(new Request('https://auth.example.test/api/auth/verify-code', {
          method: 'POST',
          headers,
          body: JSON.stringify({ email: 'admin@example.test', code, remember }),
        }), env);
        assert.equal(verify.status, 200);
        const cookie = verify.headers.get('Set-Cookie');
        assert.match(cookie, /;\s*HttpOnly;\s*Secure;\s*SameSite=Strict/);
        if (maxAge) assert.match(cookie, /;\s*Max-Age=2592000(?:;|$)/);
        else assert.doesNotMatch(cookie, /;\s*Max-Age=/);
        const session = db.prepare('SELECT expires_at, created_at FROM sessions').get();
        assert.equal(session.expires_at - session.created_at, lifetime);

        const sessionRequest = () => new Request('https://auth.example.test/api/session', {
          headers: { Origin: headers.Origin, Cookie: cookie.split(';')[0] },
        });
        assert.equal((await worker.fetch(sessionRequest(), env)).status, 200);
        db.prepare('UPDATE sessions SET expires_at = ?').run(now - 1);
        assert.equal((await worker.fetch(sessionRequest(), env)).status, 401);
      } finally {
        db.close();
      }
    });
  }
});

test('image uploads normalize common filenames without allowing paths or mismatched types', () => {
  const image = {
    name: 'Lab photo (1).png',
    contentType: 'image/png',
    base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=',
  };
  const upload = prepareUpload('test-lab', image);
  assert.match(upload.publicPath, /^\/test-lab\/uploads\/[0-9a-f]{8}-lab-photo-1\.png$/);
  assert.throws(() => prepareUpload('test-lab', { ...image, name: '../photo.png' }), /unsupported characters/);
  assert.throws(() => prepareUpload('test-lab', { ...image, name: 'folder\\photo.png' }), /unsupported characters/);
  assert.throws(() => prepareUpload('test-lab', { ...image, name: 'Lab photo.jpg' }), /does not match/);
});

test('editor and Worker use the same lab content endpoint', async () => {
  const editor = await readFile(new URL('../../public/editor/editor.js', import.meta.url), 'utf8');
  assert.match(editor, /request\(`\/api\/labs\/\$\{encodeURIComponent\(labSlug\)\}`, \{\s*method,/);

  const realFetch = globalThis.fetch;
  const writes = [];
  globalThis.fetch = async (url, options = {}) => {
    const address = String(url);
    if (address.endsWith('/access_tokens')) return Response.json({ token: 'test-token' });
    if (address.includes('/contents/src/data/faculty.yaml')) {
      return Response.json({ content: btoa('- name: Test Lab\n  slug: test-lab\n  type: managed\n') });
    }
    if (address.includes('/contents/src/content/labs/test-lab/people/')) {
      if (options.method === 'PUT') {
        writes.push(JSON.parse(options.body));
        return Response.json({ commit: { html_url: 'https://example.test/commit' } });
      }
      if (address.includes('/existing-person.md')) return Response.json({ sha: 'existing-sha' });
      return new Response(null, { status: 404 });
    }
    throw new Error(`Unexpected GitHub request: ${address}`);
  };
  try {
    const response = await worker.fetch(request('POST', {
      collection: 'people',
      id: 'new-person',
      data: { name: 'New Person', body: 'Biography' },
    }), makeEnvironment(true));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
    assert.equal(writes.length, 1);
    assert.match(Buffer.from(writes[0].content, 'base64').toString('utf8'), /name: New Person/);

    const updated = await worker.fetch(request('PUT', {
      collection: 'people',
      id: 'existing-person',
      data: { name: 'Updated Person' },
    }), makeEnvironment(true));
    assert.equal(updated.status, 200);
    assert.equal(writes.length, 2);
    assert.equal(writes[1].sha, 'existing-sha');

    const denied = await worker.fetch(request('POST', {
      collection: 'people',
      id: 'other-person',
      data: { name: 'Other Person' },
    }), makeEnvironment(false));
    assert.equal(denied.status, 403);
    assert.equal(writes.length, 2);

    const invalid = await worker.fetch(request('POST', {
      collection: 'people',
      id: '../other-lab',
      data: { name: 'Other Person' },
    }), makeEnvironment(true));
    assert.equal(invalid.status, 400);
    assert.equal(writes.length, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('only an administrator can create or convert faculty sites, with conflict protection', async () => {
  const files = new Map([
    ['src/data/faculty.yaml', '- name: Example Person\n  slug: example-person\n  area: Chemistry\n  type: redirect\n  url: https://example.test/\n  custom: retained\n'],
  ]);
  const collect = async (relative) => {
    const directory = new URL(`../../${relative}/`, import.meta.url);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await collect(path);
      else files.set(path, await readFile(new URL(`../../${path}`, import.meta.url), 'utf8'));
    }
  };
  await collect('src/content/labs/_template');
  await collect('public/_template');
  const sourceTree = [
    ...[...files.keys()].map((path) => ({ path, type: 'blob', mode: '100644', sha: `blob-${path}` })),
    { path: 'public/editor/editor.js', type: 'blob', mode: '100644', sha: 'existing-editor' },
  ];
  const adminEnvironment = makeEnvironment(true);
  adminEnvironment.DB.prepare = () => ({
    bind() { return this; },
    async first() { return { id: 'admin', email: 'admin@example.test', role: 'admin', active: 1 }; },
  });
  const makeRequest = () => new Request('https://auth.example.test/api/admin/managed-site', {
    method: 'POST',
    headers: {
      Origin: 'https://ualbanychem.org',
      Cookie: 'ualbanychem_editor_session=test-session',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ slug: 'example-person' }),
  });
  const addRequest = (data) => new Request('https://auth.example.test/api/admin/faculty', {
    method: 'POST',
    headers: {
      Origin: 'https://ualbanychem.org',
      Cookie: 'ualbanychem_editor_session=test-session',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(data),
  });
  let occupied = false;
  let branchChanged = false;
  const writes = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const address = new URL(String(url));
    const method = options.method || 'GET';
    if (address.pathname.endsWith('/access_tokens')) return Response.json({ token: 'test-token' });
    if (address.pathname.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: 'head' } });
    if (address.pathname.endsWith('/git/commits/head')) return Response.json({ tree: { sha: 'base-tree' } });
    if (address.pathname.endsWith('/git/trees/base-tree')) {
      return Response.json({
        tree: occupied ? [...sourceTree, { path: 'public/example-person/existing.txt', type: 'blob' }] : sourceTree,
        truncated: false,
      });
    }
    if (address.pathname.includes('/contents/')) {
      const path = decodeURIComponent(address.pathname.split('/contents/')[1]);
      assert.ok(['head', 'main'].includes(address.searchParams.get('ref')));
      assert.ok(files.has(path), `Unexpected file ${path}`);
      return Response.json({ content: Buffer.from(files.get(path)).toString('base64') });
    }
    if (method === 'POST' && address.pathname.endsWith('/git/trees')) {
      writes.push({ kind: 'tree', body: JSON.parse(options.body) });
      return Response.json({ sha: 'new-tree' });
    }
    if (method === 'POST' && address.pathname.endsWith('/git/commits')) {
      writes.push({ kind: 'commit', body: JSON.parse(options.body) });
      return Response.json({ sha: 'new-commit', html_url: 'https://example.test/commit' });
    }
    if (method === 'PATCH' && address.pathname.endsWith('/git/refs/heads/main')) {
      writes.push({ kind: 'ref', body: JSON.parse(options.body) });
      if (branchChanged) return Response.json({ message: 'Update is not a fast forward' }, { status: 409 });
      return Response.json({ object: { sha: 'new-commit' } });
    }
    throw new Error(`Unexpected GitHub request: ${method} ${address}`);
  };
  try {
    const denied = await worker.fetch(makeRequest(), makeEnvironment(true));
    assert.equal(denied.status, 403);
    assert.equal(writes.length, 0);

    const invalidAssignment = await worker.fetch(new Request('https://auth.example.test/api/admin/editors', {
      method: 'POST',
      headers: {
        Origin: 'https://ualbanychem.org',
        Cookie: 'ualbanychem_editor_session=test-session',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: 'editor@example.test', role: 'editor', labSlug: 'example-person' }),
    }), adminEnvironment);
    assert.equal(invalidAssignment.status, 400);
    assert.equal(writes.length, 0);

    occupied = true;
    const conflict = await worker.fetch(makeRequest(), adminEnvironment);
    assert.equal(conflict.status, 409);
    assert.equal(writes.length, 0);
    occupied = false;

    const response = await worker.fetch(makeRequest(), adminEnvironment);
    assert.equal(response.status, 200);
    assert.deepEqual(writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);
    const tree = writes[0].body;
    assert.equal(tree.base_tree, 'base-tree');
    const content = Object.fromEntries(tree.tree.map((entry) => [entry.path, entry.content]));
    const faculty = parse(content['src/data/faculty.yaml']);
    assert.equal(faculty[0].type, 'managed');
    assert.equal(faculty[0].url, undefined);
    assert.equal(faculty[0].custom, 'retained');
    const settings = parse(content['src/content/labs/example-person/settings.yaml']);
    assert.equal(settings.pi, 'Example Person');
    assert.equal(settings.group_name, 'Example Person Lab');
    assert.match(settings.banner, /^\/example-person\/uploads\//);
    assert.ok(content['public/example-person/admin/index.html']);
    assert.ok(content['src/content/labs/example-person/pages/home.md']);
    assert.deepEqual(writes[1].body.parents, ['head']);
    assert.deepEqual(writes[2].body, { sha: 'new-commit', force: false });

    branchChanged = true;
    const changed = await worker.fetch(makeRequest(), adminEnvironment);
    assert.equal(changed.status, 502);

    branchChanged = false;
    writes.length = 0;
    const newPerson = { name: 'New Person', slug: 'new-person', type: 'redirect', url: 'https://example.test/profile' };
    const addDenied = await worker.fetch(addRequest(newPerson), makeEnvironment(true));
    assert.equal(addDenied.status, 403);
    const invalidUrl = await worker.fetch(addRequest({ ...newPerson, url: 'https://ualbanychem.org/' }), adminEnvironment);
    assert.equal(invalidUrl.status, 400);
    const duplicate = await worker.fetch(addRequest({ ...newPerson, slug: 'example-person' }), adminEnvironment);
    assert.equal(duplicate.status, 409);
    const reserved = await worker.fetch(addRequest({ ...newPerson, slug: 'editor' }), adminEnvironment);
    assert.equal(reserved.status, 409);
    assert.equal(writes.length, 0);

    const addedRedirect = await worker.fetch(addRequest(newPerson), adminEnvironment);
    assert.equal(addedRedirect.status, 200);
    assert.deepEqual(writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);
    assert.equal(writes[0].body.tree.length, 1);
    const redirectFaculty = parse(writes[0].body.tree[0].content);
    assert.deepEqual(redirectFaculty[1], newPerson);

    writes.length = 0;
    const addedManaged = await worker.fetch(addRequest({ name: 'New Person', slug: 'new-person', type: 'managed' }), adminEnvironment);
    assert.equal(addedManaged.status, 200);
    const managedTree = writes[0].body.tree;
    assert.ok(managedTree.some(({ path }) => path === 'src/content/labs/new-person/settings.yaml'));
    assert.ok(managedTree.some(({ path }) => path === 'public/new-person/admin/index.html'));
    const managedFaculty = parse(managedTree.find(({ path }) => path === 'src/data/faculty.yaml').content);
    assert.equal(managedFaculty[1].type, 'managed');
    assert.equal(managedFaculty[1].name, 'New Person');
  } finally {
    globalThis.fetch = realFetch;
  }
});
