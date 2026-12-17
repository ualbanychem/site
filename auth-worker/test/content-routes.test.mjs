import { registerHooks } from 'node:module';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('./') && context.parentURL?.includes('/auth-worker/src/')) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { default: worker } = await import('../src/index.ts');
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
