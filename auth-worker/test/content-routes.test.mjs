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
const { prepareContentFile, prepareUpload } = await import('../src/content.ts');
const { normalizeOrcid, readOrcidWork } = await import('../src/orcid.ts');
const { groupCurrentPeople } = await import('../../src/data/peopleSections.ts');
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
            return { id: 'editor', session_id: 'session', email: 'editor@example.test', role: 'editor', active: 1 };
          }
          if (query.includes('FROM lab_editors')) return allowed ? { allowed: 1 } : null;
          throw new Error(`Unexpected database query: ${query}`);
        },
      };
    },
  },
  EMAIL: { async send() {} },
  OTP_PEPPER: 'test-only-pepper',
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

const labRequest = (path, method, body) => new Request(`https://auth.example.test${path}`, {
  method,
  headers: {
    Origin: 'https://ualbanychem.org',
    Cookie: 'ualbanychem_editor_session=test-session',
    'Content-Type': 'application/json',
  },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const parseFrontmatter = (source) => {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(match, 'Expected valid Markdown front matter');
  return parse(match[1]);
};

const mockGitHubForFiles = (files, { branchChanged = false, truncated = false, blobFailure = null, head = 'head' } = {}) => {
  const tree = [...files.entries()].map(([path, value], index) => ({
    path,
    type: 'blob',
    mode: '100644',
    sha: `blob-${index}`,
    size: Buffer.byteLength(value),
  }));
  const contents = new Map(tree.map((entry, index) => [entry.sha, [...files.values()][index]]));
  const writes = [];
  const batches = [];
  const fetch = async (url, options = {}) => {
    const address = new URL(String(url));
    const method = options.method || 'GET';
    if (address.pathname.endsWith('/access_tokens')) return Response.json({ token: 'test-token' });
    if (address.pathname.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: head } });
    if (address.pathname.endsWith(`/git/commits/${head}`)) return Response.json({ tree: { sha: 'tree-head' } });
    if (address.pathname.endsWith('/git/trees/tree-head')) {
      return Response.json({ tree, truncated });
    }
    if (address.pathname === '/graphql' && method === 'POST') {
      assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer test-token');
      const { query, variables } = JSON.parse(options.body);
      assert.equal(variables.owner, 'example');
      assert.equal(variables.name, 'example');
      const aliases = [...query.matchAll(/blob(\d+): object\(expression: \$sha\1\)/g)];
      assert.ok(aliases.length > 0 && aliases.length <= 20);
      batches.push(aliases.length);
      if (blobFailure === 'graphql-error') return Response.json({ errors: [{ message: 'scan error' }] });
      const repository = {};
      for (const [, index] of aliases) {
        const sha = variables[`sha${index}`];
        assert.ok(contents.has(sha));
        const content = Buffer.from(contents.get(sha));
        repository[`blob${index}`] = {
          oid: sha,
          byteSize: content.length,
          isBinary: false,
          isTruncated: blobFailure === 'truncated',
          text: blobFailure === 'unreadable' ? null : content.toString('utf8'),
        };
      }
      return Response.json({ data: { repository } });
    }
    if (address.pathname.includes('/contents/')) {
      const path = decodeURIComponent(address.pathname.split('/contents/')[1]);
      if (!files.has(path)) return Response.json({ message: 'Not Found' }, { status: 404 });
      return Response.json({ content: Buffer.from(files.get(path)).toString('base64') });
    }
    if (address.pathname.includes('/git/blobs/')) {
      const sha = address.pathname.split('/').pop();
      if (!contents.has(sha)) return Response.json({ message: 'Not Found' }, { status: 404 });
      return Response.json({
        encoding: 'base64',
        content: Buffer.from(contents.get(sha)).toString('base64'),
      });
    }
    if (method === 'POST' && address.pathname.endsWith('/git/trees')) {
      const body = JSON.parse(options.body);
      writes.push({ kind: 'tree', body });
      return Response.json({ sha: 'new-tree' });
    }
    if (method === 'POST' && address.pathname.endsWith('/git/commits')) {
      const body = JSON.parse(options.body);
      writes.push({ kind: 'commit', body });
      return Response.json({ sha: 'new-commit', html_url: 'https://example.test/commit' });
    }
    if (method === 'PATCH' && address.pathname.endsWith('/git/refs/heads/main')) {
      const body = JSON.parse(options.body);
      writes.push({ kind: 'ref', body });
      if (branchChanged) return Response.json({ message: 'Update is not a fast forward' }, { status: 422 });
      return Response.json({ object: { sha: 'new-commit' } });
    }
    throw new Error(`Unexpected GitHub request: ${method} ${address}`);
  };
  return { fetch, writes, batches };
};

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

test('settings page names and removed people metadata are bounded and preserved', () => {
  const settings = prepareContentFile('test-lab', 'settings', undefined, {
    navigation: { facilities: false, research: true },
    page_names: { home: 'Welcome', teaching: 'Courses' },
    show_home_banner: true,
  });
  const parsedSettings = parse(Buffer.from(settings.content).toString('utf8'));
  assert.deepEqual(parsedSettings.navigation, { facilities: false, research: true });
  assert.deepEqual(parsedSettings.page_names, { home: 'Welcome', teaching: 'Courses' });
  assert.equal(parsedSettings.show_home_banner, true);
  assert.throws(() => prepareContentFile('test-lab', 'settings', undefined, {
    show_home_banner: 'yes',
  }), /Show homepage banner must be on or off/);
  assert.throws(() => prepareContentFile('test-lab', 'settings', undefined, {
    page_names: { facilities: 'Facilities' },
  }), /unsupported page/);
  assert.throws(() => prepareContentFile('test-lab', 'settings', undefined, {
    page_names: { home: 'x'.repeat(201) },
  }), /too long/);
  const longName = prepareContentFile('test-lab', 'settings', undefined, {
    page_names: { home: 'x'.repeat(200) },
  });
  assert.equal(parse(longName.content).page_names.home.length, 200);
  const person = prepareContentFile('test-lab', 'people', 'former-member', {
    name: 'Former Member',
    alumni: true,
    removed: true,
    order: 4,
  });
  assert.match(person.content, /alumni: true/);
  assert.match(person.content, /removed: true/);
  assert.match(person.content, /order: 4/);
  assert.throws(() => prepareContentFile('test-lab', 'people', 'former-member', {
    name: 'Former Member',
    removed: 'yes',
  }), /Removed must be on or off/);
});

test('people sections and assignments validate and round-trip through content serialization', () => {
  const sections = {
    enabled: true,
    groups: [{ id: 'phd', name: 'Doctoral researchers', visible: false }, { id: 'professor' }],
  };
  const settings = prepareContentFile('test-lab', 'settings', undefined, { people_sections: sections });
  assert.deepEqual(parse(settings.content).people_sections, sections);
  const person = prepareContentFile('test-lab', 'people', 'alice', {
    name: 'Alice', section: 'phd', order: 2, alumni: false, removed: false, body: 'Biography',
  });
  assert.deepEqual(parseFrontmatter(person.content), {
    name: 'Alice', order: 2, alumni: false, removed: false, section: 'phd',
  });
  assert.match(person.content, /Biography/);
  for (const section of ['', undefined]) {
    const blank = prepareContentFile('test-lab', 'people', 'alice', { name: 'Alice', section });
    assert.equal(parseFrontmatter(blank.content).section, undefined);
  }
  for (const section of ['invalid', null, 2]) {
    assert.throws(() => prepareContentFile('test-lab', 'people', 'alice', { name: 'Alice', section }));
  }
  for (const people_sections of [
    null, { enabled: 'true' }, { groups: {} }, { extra: true },
    { groups: [{ id: 'invalid' }] }, { groups: [{ id: 'phd' }, { id: 'phd' }] },
    { groups: [{ id: 'phd', name: '' }] }, { groups: [{ id: 'phd', name: 'x'.repeat(201) }] },
    { groups: [{ id: 'phd', visible: 'false' }] }, { groups: [{ id: 'phd', extra: true }] },
  ]) {
    assert.throws(() => prepareContentFile('test-lab', 'settings', undefined, { people_sections }));
  }
});

test('current people group in configured order without losing or duplicating anyone', () => {
  const member = (name, section) => ({ entry: { data: { name, section } } });
  const people = [
    member('First PhD', 'phd'), member('No section'), member('Professor', 'professor'),
    member('Hidden', 'ms'), member('Second PhD', 'phd'), member('Default group', 'bs'),
  ];
  assert.deepEqual(groupCurrentPeople(people), [{ name: null, people }]);
  assert.deepEqual(groupCurrentPeople(people, { enabled: false }), [{ name: null, people }]);
  const groups = groupCurrentPeople(people, {
    enabled: true,
    groups: [
      { id: 'phd', name: 'Doctoral researchers' }, { id: 'ms', visible: false },
      { id: 'professor' },
    ],
  });
  assert.deepEqual(groups.map(({ name, people: members }) => [
    name, members.map(({ entry }) => entry.data.name),
  ]), [
    ['Doctoral researchers', ['First PhD', 'Second PhD']],
    ['The Professor', ['Professor']],
    ['B.S. Students', ['Default group']],
    ['Other members', ['No section', 'Hidden']],
  ]);
  assert.equal(groups.flatMap(({ people: members }) => members).length, people.length);
  assert.deepEqual(groupCurrentPeople([], { enabled: true }), []);
  const defaults = ['professor', 'postdoctoral', 'phd', 'ms', 'graduate', 'bs', 'technician']
    .map((section) => member(section, section));
  assert.deepEqual(groupCurrentPeople(defaults, { enabled: true }).map(({ name }) => name), [
    'The Professor', 'Postdoctoral Scholars', 'Ph.D. Students', 'M.S. Students',
    'Graduate Students', 'B.S. Students', 'Technician',
  ]);
  assert.equal(groupCurrentPeople([member('Unassigned', '')], { enabled: true })[0].name, 'Other members');
});

test('member ordering is authorized, validates the exact current set, and commits atomically', async () => {
  const files = new Map([
    ['src/data/faculty.yaml', '- name: Test Lab\n  slug: test-lab\n  type: managed\n'],
    ['src/content/labs/test-lab/people/alice.md', '---\nname: Alice\nsection: phd\norder: 10\n---\nAlice bio\n'],
    ['src/content/labs/test-lab/people/bob.md', '---\nname: Bob\nalumni: false\n---\nBob bio\n'],
    ['src/content/labs/test-lab/people/retired.md', '---\nname: Retired\nalumni: true\norder: 7\n---\nRetired bio\n'],
    ['src/content/labs/test-lab/people/removed.md', '---\nname: Removed\nremoved: true\norder: 8\n---\nRemoved bio\n'],
  ]);
  const mock = mockGitHubForFiles(files);
  const realFetch = globalThis.fetch;
  globalThis.fetch = mock.fetch;
  try {
    const path = '/api/labs/test-lab/people/order';
    const denied = await worker.fetch(labRequest(path, 'PUT', { ids: ['bob', 'alice'] }), makeEnvironment(false));
    assert.equal(denied.status, 403);
    assert.equal(mock.writes.length, 0);

    const incomplete = await worker.fetch(labRequest(path, 'PUT', { ids: ['alice'] }), makeEnvironment(true));
    assert.equal(incomplete.status, 400);
    const duplicate = await worker.fetch(labRequest(path, 'PUT', { ids: ['alice', 'alice'] }), makeEnvironment(true));
    assert.equal(duplicate.status, 400);
    const invalidId = await worker.fetch(labRequest(path, 'PUT', { ids: ['alice', '../bob'] }), makeEnvironment(true));
    assert.equal(invalidId.status, 400);
    assert.equal(mock.writes.length, 0);

    const response = await worker.fetch(labRequest(path, 'PUT', { ids: ['bob', 'alice'] }), makeEnvironment(true));
    assert.equal(response.status, 200);
    assert.deepEqual(mock.writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);
    const updates = mock.writes[0].body.tree;
    assert.deepEqual(updates.map(({ path: filePath }) => filePath), [
      'src/content/labs/test-lab/people/bob.md',
      'src/content/labs/test-lab/people/alice.md',
    ]);
    assert.equal(parseFrontmatter(updates[0].content).order, 0);
    assert.equal(parseFrontmatter(updates[1].content).order, 1);
    assert.equal(parseFrontmatter(updates[1].content).section, 'phd');
    assert.deepEqual(mock.writes[1].body.parents, ['head']);
    assert.deepEqual(mock.writes[2].body, { sha: 'new-commit', force: false });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('publication order saves once, preserves settings, and rejects stale or incomplete lists', async () => {
  const files = new Map([
    ['src/data/faculty.yaml', '- name: Test Lab\n  slug: test-lab\n  type: managed\n'],
    ['src/content/labs/test-lab/settings.yaml', 'group_name: Test Lab\nshow_alumni: true\npublication_order:\n  - paper-a\n  - paper-b\n'],
    ['src/content/labs/test-lab/publications/paper-a.md', '---\ntitle: A\nauthors: Author\nyear: 2024\n---\n'],
    ['src/content/labs/test-lab/publications/paper-b.md', '---\ntitle: B\nauthors: Author\nyear: 2024\n---\n'],
    ['src/content/labs/test-lab/publications/paper-c.md', '---\ntitle: C\nauthors: Author\nyear: 2023\n---\n'],
  ]);
  const realFetch = globalThis.fetch;
  const path = '/api/labs/test-lab/publications/order';
  const payload = { head: 'head', ids: ['paper-b', 'paper-a', 'paper-c'] };
  try {
    let github = mockGitHubForFiles(files);
    globalThis.fetch = github.fetch;
    assert.equal((await worker.fetch(labRequest(path, 'PUT', payload), makeEnvironment(false))).status, 403);
    for (const ids of [['paper-a'], ['paper-a', 'paper-a', 'paper-c'], ['paper-a', 'paper-b', '../other']]) {
      assert.equal((await worker.fetch(labRequest(path, 'PUT', { head: 'head', ids }), makeEnvironment(true))).status, 400);
    }
    assert.equal((await worker.fetch(labRequest(path, 'PUT', { ...payload, head: 'old' }), makeEnvironment(true))).status, 409);
    assert.equal(github.writes.length, 0);
    const saved = await worker.fetch(labRequest(path, 'PUT', payload), makeEnvironment(true));
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).head, 'new-commit');
    assert.deepEqual(github.writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);
    const updates = github.writes[0].body.tree;
    assert.equal(updates.length, 1);
    assert.equal(updates[0].path, 'src/content/labs/test-lab/settings.yaml');
    const settings = parse(updates[0].content);
    assert.deepEqual(settings.publication_order, payload.ids);
    assert.equal(settings.group_name, 'Test Lab');
    assert.equal(settings.show_alumni, true);
    const settingsSave = prepareContentFile('test-lab', 'settings', '', settings);
    assert.deepEqual(parse(settingsSave.content).publication_order, payload.ids);
    assert.throws(() => prepareContentFile('test-lab', 'settings', '', {
      ...settings, publication_order: ['paper-a', 'paper-a'],
    }), /unique publication IDs/);
    github = mockGitHubForFiles(files, { branchChanged: true });
    globalThis.fetch = github.fetch;
    assert.equal((await worker.fetch(labRequest(path, 'PUT', payload), makeEnvironment(true))).status, 409);
    assert.equal(github.writes.at(-1).body.force, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('publication fields accept free-text years and preserve details and TOC images', () => {
  const data = {
    authors: 'A. Author',
    title: 'A publication',
    year: 'In press, 2027/28',
    journal: 'Journal',
    volume: 'Volume special issue',
    issue: 'Issue A',
    pages: 'e123–e456',
    doi: 'doi: unusual value',
    url: 'https://example.test/article',
    image: '/test-lab/uploads/toc.png',
    body: 'x'.repeat(100_001),
  };
  const saved = prepareContentFile('test-lab', 'publications', 'paper', data);
  const parsed = parseFrontmatter(saved.content);
  for (const [key, value] of Object.entries(data)) {
    if (key !== 'body') assert.equal(parsed[key], value);
  }
  assert.ok(saved.content.endsWith(`${data.body}\n`));
  assert.equal(parseFrontmatter(prepareContentFile('test-lab', 'publications', 'paper', {
    ...data, year: 180, volume: 'x'.repeat(20_001),
  }).content).year, 180);
  assert.equal(parseFrontmatter(prepareContentFile('test-lab', 'publications', 'paper', {
    ...data, year: '',
  }).content).year, '');
  assert.throws(() => prepareContentFile('test-lab', 'publications', 'paper', {
    ...data, url: 'javascript:alert(1)',
  }), /http or https/);
});

test('ORCID import previews public works and atomically skips existing publications', async () => {
  const orcid = '0000-0002-1825-0097';
  const prefix = 'src/content/labs/test-lab/publications/';
  const files = new Map([
    ['src/data/faculty.yaml', '- name: Test Lab\n  slug: test-lab\n  type: managed\n'],
    [`${prefix}existing.md`, '---\nauthors: Existing\ntitle: Existing paper\nyear: 2020\ndoi: https://doi.org/10.1000/EXISTING\n---\n'],
  ]);
  const summary = (id, title, doi) => ({
    'put-code': id, title: { title: { value: title } },
    'publication-date': { year: { value: '2025' } },
    'external-ids': { 'external-id': [{ 'external-id-type': 'doi', 'external-id-value': doi, 'external-id-relationship': 'self' }] },
    type: 'journal-article',
  });
  const work = (id, title, doi) => ({
    ...summary(id, title, doi),
    citation: { 'citation-type': 'bibtex', 'citation-value': `@article{test,author={Author, Alice and Writer, Bob},journal={Journal Test},volume={5},number={2},pages={1--7}}` },
    url: { value: 'https://example.test/article' },
  });
  const realFetch = globalThis.fetch;
  const setup = (github) => {
    globalThis.fetch = async (url, options) => {
      const parsed = new URL(String(url));
      if (parsed.hostname !== 'pub.orcid.org') return github.fetch(url, options);
      if (parsed.pathname.endsWith('/works')) return Response.json({
        group: [
          { 'work-summary': [summary(101, 'New paper', '10.1000/new')] },
          { 'work-summary': [summary(102, 'Different title', '10.1000/existing')] },
        ],
      });
      if (parsed.pathname.endsWith('/work/101')) return Response.json(work(101, 'New paper', '10.1000/new'));
      if (parsed.pathname.endsWith('/work/102')) return Response.json(work(102, 'Different title', '10.1000/existing'));
      return Response.json({}, { status: 404 });
    };
  };
  try {
    const github = mockGitHubForFiles(files);
    setup(github);
    const endpoint = '/api/labs/test-lab/orcid';
    const denied = await worker.fetch(labRequest(`${endpoint}?id=${orcid}`, 'GET'), makeEnvironment(false));
    assert.equal(denied.status, 403);
    const invalid = await worker.fetch(labRequest(`${endpoint}?id=0000-0002-1825-0098`, 'GET'), makeEnvironment(true));
    assert.equal(invalid.status, 400);
    const preview = await worker.fetch(labRequest(`${endpoint}?id=${orcid}`, 'GET'), makeEnvironment(true));
    assert.equal(preview.status, 200);
    assert.deepEqual((await preview.json()).works.map(({ id }) => id), ['101', '102']);
    const tooMany = await worker.fetch(labRequest(endpoint, 'POST', {
      orcid, works: Array.from({ length: 16 }, (_, index) => String(index + 1)),
    }), makeEnvironment(true));
    assert.equal(tooMany.status, 400);
    assert.equal(github.writes.length, 0);
    const response = await worker.fetch(labRequest(endpoint, 'POST', { orcid, works: ['101', '102'] }), makeEnvironment(true));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.imported, 1);
    assert.deepEqual(result.skipped, ['Different title']);
    assert.deepEqual(github.writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);
    const added = github.writes[0].body.tree[0];
    assert.equal(added.path, `${prefix}orcid-0000000218250097-101.md`);
    const data = parseFrontmatter(added.content);
    assert.equal(data.authors, 'Author, Alice and Writer, Bob');
    assert.equal(data.journal, 'Journal Test');
    assert.equal(data.volume, '5');
    assert.equal(data.issue, '2');
    assert.equal(data.pages, '1--7');
    assert.equal(data.orcid_work, `${orcid}/101`);
    assert.equal(data.url, 'https://example.test/article');
    assert.deepEqual(github.writes[2].body, { sha: 'new-commit', force: false });

    files.set(added.path, added.content);
    const repeat = mockGitHubForFiles(files);
    setup(repeat);
    const repeated = await worker.fetch(labRequest(endpoint, 'POST', { orcid, works: ['101'] }), makeEnvironment(true));
    assert.equal((await repeated.json()).imported, 0);
    assert.equal(repeat.writes.length, 0);

    const conflict = mockGitHubForFiles(new Map([...files].filter(([path]) => path !== added.path)), { branchChanged: true });
    setup(conflict);
    assert.equal((await worker.fetch(labRequest(endpoint, 'POST', { orcid, works: ['101'] }), makeEnvironment(true))).status, 409);
    assert.equal(conflict.writes.at(-1).body.force, false);

    const unreadable = mockGitHubForFiles(files, { blobFailure: 'unreadable' });
    setup(unreadable);
    assert.equal((await worker.fetch(labRequest(endpoint, 'POST', { orcid, works: ['101'] }), makeEnvironment(true))).status, 502);
    assert.equal(unreadable.writes.length, 0);

    const missing = await worker.fetch(labRequest(endpoint, 'POST', { orcid, works: ['404'] }), makeEnvironment(true));
    assert.equal(missing.status, 400);
    assert.equal(unreadable.writes.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('ORCID scan handles 2,000 publications safely across requests and commits', async () => {
  const orcid = '0000-0002-1825-0097';
  const endpoint = '/api/labs/test-lab/orcid';
  const prefix = 'src/content/labs/test-lab/publications/';
  const files = new Map([
    ['src/data/faculty.yaml', '- name: Test Lab\n  slug: test-lab\n  type: managed\n'],
    ['src/content/labs/test-lab/settings.yaml', 'group_name: Test Lab\n'],
  ]);
  for (let index = 0; index < 1999; index += 1) {
    files.set(`${prefix}old-${index}.md`, `---\ntitle: Existing paper ${index}\nauthors: Author\ndoi: 10.1000/existing-${index}\n---\n`);
  }
  const summary = (id, title, doi) => ({
    'put-code': id, title: { title: { value: title } },
    'external-ids': { 'external-id': [{ 'external-id-type': 'doi', 'external-id-value': doi }] },
    type: 'journal-article',
  });
  const summaries = [
    summary(101, 'New paper', '10.1000/new'),
    summary(102, 'Different title', '10.1000/existing-1998'),
    summary(103, 'Another paper', '10.1000/another'),
  ];
  let github = mockGitHubForFiles(files);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const parsed = new URL(String(url));
    if (parsed.hostname !== 'pub.orcid.org') return github.fetch(url, options);
    if (parsed.pathname.endsWith('/works')) return Response.json({ group: summaries.map((item) => ({ 'work-summary': [item] })) });
    const item = summaries.find((entry) => parsed.pathname.endsWith(`/work/${entry['put-code']}`));
    return item ? Response.json(item) : Response.json({}, { status: 404 });
  };
  const scanRequest = (scan) => labRequest(`${endpoint}/scan`, 'POST', { scan });
  try {
    const contentPath = '/api/labs/test-lab';
    const initial = await worker.fetch(labRequest(`${contentPath}?paged=1`, 'GET'), makeEnvironment(true));
    assert.equal(initial.status, 200);
    const page = await initial.json();
    assert.equal(page.publicationTotal, 1999);
    assert.equal(page.publicationHead, 'head');
    assert.deepEqual(page.content.publications, []);
    let offset = 0;
    let loaded = 0;
    while (offset < page.publicationTotal) {
      const before = github.batches.length;
      const batch = await worker.fetch(labRequest(`${contentPath}/publications/batch?head=head&offset=${offset}`, 'GET'), makeEnvironment(true));
      assert.equal(batch.status, 200);
      assert.ok(github.batches.length - before <= 2);
      const data = await batch.json();
      loaded += data.publications.length;
      offset = data.next;
    }
    assert.equal(loaded, 1999);
    assert.equal((await worker.fetch(labRequest(`${contentPath}/publications/batch?head=stale&offset=0`, 'GET'), makeEnvironment(true))).status, 409);
    assert.equal((await worker.fetch(labRequest(`${contentPath}/publications/batch?head=head&offset=-1`, 'GET'), makeEnvironment(true))).status, 400);
    assert.equal((await worker.fetch(labRequest(`${contentPath}/publications/batch?head=head&offset=0`, 'GET'), makeEnvironment(false))).status, 403);
    assert.equal((await worker.fetch(scanRequest(null), makeEnvironment(false))).status, 403);
    let response = await worker.fetch(scanRequest(null), makeEnvironment(true));
    assert.equal(response.status, 200);
    let result = await response.json();
    assert.equal(result.checked, 40);
    assert.equal(result.total, 1999);
    assert.equal((await worker.fetch(labRequest(endpoint, 'POST', {
      orcid, works: ['101'], scan: result.scan,
    }), makeEnvironment(true))).status, 400);
    const tampered = { ...result.scan, payload: result.scan.payload.replace('"offset":40', '"offset":1999') };
    assert.equal((await worker.fetch(scanRequest(tampered), makeEnvironment(true))).status, 400);
    const expiredPayload = JSON.stringify({ ...JSON.parse(result.scan.payload), expires: 0 });
    const expired = {
      payload: expiredPayload,
      signature: createHmac('sha256', 'test-only-pepper').update(`orcid-scan-v1:${expiredPayload}`).digest('hex'),
    };
    assert.equal((await worker.fetch(scanRequest(expired), makeEnvironment(true))).status, 400);
    assert.equal((await worker.fetch(labRequest('/api/labs/other-lab/orcid/scan', 'POST', { scan: result.scan }), makeEnvironment(true))).status, 400);
    github = mockGitHubForFiles(files, { blobFailure: 'unreadable' });
    assert.equal((await worker.fetch(scanRequest(result.scan), makeEnvironment(true))).status, 502);
    assert.equal(github.writes.length, 0);
    github = mockGitHubForFiles(files, { head: 'different-head' });
    assert.equal((await worker.fetch(scanRequest(result.scan), makeEnvironment(true))).status, 409);

    github = mockGitHubForFiles(files);
    while (result.checked < result.total) {
      const before = github.batches.length;
      response = await worker.fetch(scanRequest(result.scan), makeEnvironment(true));
      assert.equal(response.status, 200);
      assert.ok(github.batches.length - before <= 2);
      result = await response.json();
    }
    assert.equal(result.checked, 1999);

    github = mockGitHubForFiles(files, { head: 'different-head' });
    assert.equal((await worker.fetch(labRequest(endpoint, 'POST', {
      orcid, works: ['101'], scan: result.scan,
    }), makeEnvironment(true))).status, 409);
    assert.equal(github.writes.length, 0);

    github = mockGitHubForFiles(files, { branchChanged: true });
    response = await worker.fetch(labRequest(endpoint, 'POST', {
      orcid, works: ['101'], scan: result.scan,
    }), makeEnvironment(true));
    assert.equal(response.status, 409);
    assert.equal(github.writes.at(-1).body.force, false);

    github = mockGitHubForFiles(files);
    response = await worker.fetch(labRequest(endpoint, 'POST', {
      orcid, works: ['101', '102'], scan: result.scan,
    }), makeEnvironment(true));
    assert.equal(response.status, 200);
    result = await response.json();
    assert.equal(result.imported, 1);
    assert.deepEqual(result.skipped, ['Different title']);
    const added = github.writes[0].body.tree[0];
    files.set(added.path, added.content);

    github = mockGitHubForFiles(files, { head: 'new-commit' });
    response = await worker.fetch(labRequest(endpoint, 'POST', {
      orcid, works: ['101'], scan: result.scan,
    }), makeEnvironment(true));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).imported, 0);
    assert.equal(github.writes.length, 0);
    response = await worker.fetch(labRequest(endpoint, 'POST', {
      orcid, works: ['103'], scan: result.scan,
    }), makeEnvironment(true));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /2,000/);
    assert.equal(github.writes.length, 0);

    files.set(`${prefix}over-limit.md`, '---\ntitle: Extra\nauthors: Author\n---\n');
    github = mockGitHubForFiles(files);
    response = await worker.fetch(scanRequest(null), makeEnvironment(true));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /2,000/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('ORCID imports report missing authors and reject invalid IDs', async () => {
  assert.equal(normalizeOrcid('https://orcid.org/0000-0002-1825-0097'), '0000-0002-1825-0097');
  assert.throws(() => normalizeOrcid('0000-0002-1825-0098'), /check digit/);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    title: { title: { value: 'Untitled authors' } },
    url: { value: 'javascript:alert(1)' },
  });
  try {
    const work = await readOrcidWork('0000-0002-1825-0097', '1');
    assert.equal(work.authors, 'Authors not provided by ORCID');
    assert.equal(work.missingAuthors, true);
    assert.equal(work.omittedUrl, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('publication deletion requires lab access and removes only the requested publication', async () => {
  const path = 'src/content/labs/test-lab/publications/example.md';
  const files = new Map([
    ['src/data/faculty.yaml', '- name: Test Lab\n  slug: test-lab\n  type: managed\n'],
    [path, '---\nauthors: Example Author\ntitle: Example\nyear: 2026\n---\n'],
    ['src/content/labs/other-lab/publications/example.md', 'Other lab'],
  ]);
  const realFetch = globalThis.fetch;
  try {
    const mock = mockGitHubForFiles(files);
    globalThis.fetch = mock.fetch;
    const url = '/api/labs/test-lab/publications/example';
    assert.equal((await worker.fetch(labRequest(url, 'DELETE'), makeEnvironment(false))).status, 403);
    assert.equal((await worker.fetch(labRequest('/api/labs/test-lab/publications/missing', 'DELETE'), makeEnvironment(true))).status, 404);
    assert.equal(mock.writes.length, 0);
    assert.equal((await worker.fetch(labRequest(url, 'DELETE'), makeEnvironment(true))).status, 200);
    assert.deepEqual(mock.writes[0].body.tree, [{ path, mode: '100644', type: 'blob', sha: null }]);
    assert.deepEqual(mock.writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);
    assert.deepEqual(mock.writes[2].body, { sha: 'new-commit', force: false });

    const conflict = mockGitHubForFiles(files, { branchChanged: true });
    globalThis.fetch = conflict.fetch;
    assert.equal((await worker.fetch(labRequest(url, 'DELETE'), makeEnvironment(true))).status, 409);
    assert.equal(conflict.writes.at(-1).body.force, false);

    const incomplete = mockGitHubForFiles(files, { truncated: true });
    globalThis.fetch = incomplete.fetch;
    assert.equal((await worker.fetch(labRequest(url, 'DELETE'), makeEnvironment(true))).status, 502);
    assert.equal(incomplete.writes.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('person deletion keeps shared photos and removes exclusive own-lab photos in one commit', async () => {
  const personPath = 'src/content/labs/test-lab/people/alice.md';
  const imagePath = 'public/test-lab/uploads/portrait.png';
  const baseFiles = () => new Map([
    ['src/data/faculty.yaml', '- name: Test Lab\n  slug: test-lab\n  type: managed\n'],
    [personPath, '---\nname: Alice\nphoto: /test-lab/uploads/portrait.png\nalumni: true\norder: 9\n---\nAlice bio\n'],
    [imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ]);
  const realFetch = globalThis.fetch;
  try {
    const sharedFiles = baseFiles();
    sharedFiles.set(
      'src/content/labs/other-lab/pages/home.md',
      '---\ntitle: Lab\n---\nProgress: 100% complete. Shared image: %2Ftest-lab%2Fuploads%2Fportrait%2Epng\n',
    );
    const shared = mockGitHubForFiles(sharedFiles);
    globalThis.fetch = shared.fetch;
    const denied = await worker.fetch(
      labRequest('/api/labs/test-lab/people/alice', 'DELETE'),
      makeEnvironment(false),
    );
    assert.equal(denied.status, 403);
    assert.equal(shared.writes.length, 0);
    const sharedResponse = await worker.fetch(
      labRequest('/api/labs/test-lab/people/alice', 'DELETE'),
      makeEnvironment(true),
    );
    assert.equal(sharedResponse.status, 200);
    assert.equal((await sharedResponse.json()).photoDeleted, false);
    assert.deepEqual(shared.writes[0].body.tree, [
      { path: personPath, mode: '100644', type: 'blob', sha: null },
    ]);
    assert.deepEqual(shared.writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);

    const exclusive = mockGitHubForFiles(baseFiles());
    globalThis.fetch = exclusive.fetch;
    const exclusiveResponse = await worker.fetch(
      labRequest('/api/labs/test-lab/people/alice', 'DELETE'),
      makeEnvironment(true),
    );
    assert.equal(exclusiveResponse.status, 200);
    assert.equal((await exclusiveResponse.json()).photoDeleted, true);
    assert.deepEqual(exclusive.writes[0].body.tree.map(({ path: filePath, sha }) => [filePath, sha]), [
      [personPath, null],
      [imagePath, null],
    ]);
    assert.deepEqual(exclusive.writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);

    const externalFiles = baseFiles();
    externalFiles.set(
      personPath,
      '---\nname: Alice\nphoto: https://images.example.test/alice.png\n---\nAlice bio\n',
    );
    const external = mockGitHubForFiles(externalFiles);
    globalThis.fetch = external.fetch;
    const externalResponse = await worker.fetch(
      labRequest('/api/labs/test-lab/people/alice', 'DELETE'),
      makeEnvironment(true),
    );
    assert.equal(externalResponse.status, 200);
    assert.equal((await externalResponse.json()).photoDeleted, false);
    assert.deepEqual(external.writes[0].body.tree.map(({ path: filePath }) => filePath), [personPath]);

    const truncated = mockGitHubForFiles(baseFiles(), { truncated: true });
    globalThis.fetch = truncated.fetch;
    const truncatedResponse = await worker.fetch(
      labRequest('/api/labs/test-lab/people/alice', 'DELETE'),
      makeEnvironment(true),
    );
    assert.equal(truncatedResponse.status, 502);
    assert.equal(truncated.writes.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('person deletion scans multiple GraphQL batches and preserves late references', async () => {
  const personPath = 'src/content/labs/test-lab/people/alice.md';
  const imagePath = 'public/test-lab/uploads/portrait.png';
  const files = new Map([
    ['src/data/faculty.yaml', '- name: Test Lab\n  slug: test-lab\n  type: managed\n'],
    [personPath, '---\nname: Alice\nphoto: /test-lab/uploads/portrait.png\n---\n'],
    [imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47])],
  ]);
  for (let index = 0; index < 105; index += 1) {
    files.set(`docs/file-${index}.md`, 'Unrelated content');
  }
  const realFetch = globalThis.fetch;
  try {
    const exclusive = mockGitHubForFiles(files);
    globalThis.fetch = exclusive.fetch;
    const response = await worker.fetch(
      labRequest('/api/labs/test-lab/people/alice', 'DELETE'),
      makeEnvironment(true),
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).photoDeleted, true);
    assert.equal(exclusive.batches.length, 12);
    assert.deepEqual(exclusive.writes[0].body.tree.map(({ path }) => path), [personPath, imagePath]);
    assert.deepEqual(exclusive.writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);

    files.set('docs/file-104.jpg', 'See portrait%2Epng');
    const shared = mockGitHubForFiles(files);
    globalThis.fetch = shared.fetch;
    const sharedResponse = await worker.fetch(
      labRequest('/api/labs/test-lab/people/alice', 'DELETE'),
      makeEnvironment(true),
    );
    assert.equal(sharedResponse.status, 200);
    assert.equal((await sharedResponse.json()).photoDeleted, false);
    assert.equal(shared.batches.length, 12);
    assert.deepEqual(shared.writes[0].body.tree.map(({ path }) => path), [personPath]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('person deletion preserves the photo when a full reference scan exceeds the subrequest budget', async () => {
  const personPath = 'src/content/labs/test-lab/people/alice.md';
  const files = new Map([
    ['src/data/faculty.yaml', '- name: Test Lab\n  slug: test-lab\n  type: managed\n'],
    [personPath, '---\nname: Alice\nphoto: /test-lab/uploads/portrait.png\n---\n'],
    ['public/test-lab/uploads/portrait.png', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
  ]);
  for (let index = 0; index < 600; index += 1) {
    files.set(`docs/file-${index}.md`, index === 599 ? 'portrait.png' : 'Unrelated content');
  }
  const mock = mockGitHubForFiles(files);
  const realFetch = globalThis.fetch;
  globalThis.fetch = mock.fetch;
  try {
    const response = await worker.fetch(
      labRequest('/api/labs/test-lab/people/alice', 'DELETE'),
      makeEnvironment(true),
    );
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.photoDeleted, false);
    assert.match(result.photoPreservedReason, /too large to check all references safely/i);
    assert.equal(mock.batches.length, 0);
    assert.deepEqual(mock.writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);
    assert.deepEqual(mock.writes[0].body.tree, [
      { path: personPath, mode: '100644', type: 'blob', sha: null },
    ]);
    assert.deepEqual(mock.writes[1].body.parents, ['head']);
    assert.deepEqual(mock.writes[2].body, { sha: 'new-commit', force: false });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('person deletion preserves photos when GraphQL blobs are incomplete or unreadable', async (t) => {
  for (const blobFailure of ['truncated', 'unreadable', 'graphql-error']) {
    await t.test(blobFailure, async () => {
      const personPath = 'src/content/labs/test-lab/people/alice.md';
      const files = new Map([
        ['src/data/faculty.yaml', '- name: Test Lab\n  slug: test-lab\n  type: managed\n'],
        [personPath, '---\nname: Alice\nphoto: /test-lab/uploads/portrait.png\n---\n'],
        ['public/test-lab/uploads/portrait.png', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
      ]);
      const mock = mockGitHubForFiles(files, { blobFailure });
      const realFetch = globalThis.fetch;
      globalThis.fetch = mock.fetch;
      try {
        const response = await worker.fetch(
          labRequest('/api/labs/test-lab/people/alice', 'DELETE'),
          makeEnvironment(true),
        );
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.photoDeleted, false);
        assert.match(result.photoPreservedReason, /incomplete or unreadable/i);
        assert.deepEqual(mock.writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);
        assert.deepEqual(mock.writes[0].body.tree.map(({ path }) => path), [personPath]);
      } finally {
        globalThis.fetch = realFetch;
      }
    });
  }
});

test('member ordering reports a non-fast-forward conflict without forcing the branch', async () => {
  const files = new Map([
    ['src/data/faculty.yaml', '- name: Test Lab\n  slug: test-lab\n  type: managed\n'],
    ['src/content/labs/test-lab/people/alice.md', '---\nname: Alice\n---\n'],
  ]);
  const mock = mockGitHubForFiles(files, { branchChanged: true });
  const realFetch = globalThis.fetch;
  globalThis.fetch = mock.fetch;
  try {
    const response = await worker.fetch(
      labRequest('/api/labs/test-lab/people/order', 'PUT', { ids: ['alice'] }),
      makeEnvironment(true),
    );
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /repository changed/i);
    assert.deepEqual(mock.writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);
    assert.equal(mock.writes.at(-1).body.force, false);
  } finally {
    globalThis.fetch = realFetch;
  }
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

test('saving a page creates missing page text and updates existing text', async () => {
  const realFetch = globalThis.fetch;
  const writes = [];
  globalThis.fetch = async (url, options = {}) => {
    const address = String(url);
    if (address.endsWith('/access_tokens')) return Response.json({ token: 'test-token' });
    if (address.includes('/contents/src/data/faculty.yaml')) {
      return Response.json({ content: btoa('- name: Test Lab\n  slug: test-lab\n  type: managed\n') });
    }
    if (address.includes('/contents/src/content/labs/test-lab/pages/')) {
      if (options.method === 'PUT') {
        writes.push(JSON.parse(options.body));
        return Response.json({ commit: { html_url: 'https://example.test/commit' } });
      }
      if (address.includes('/home.md')) return Response.json({ sha: 'existing-sha' });
      return new Response(null, { status: 404 });
    }
    throw new Error(`Unexpected GitHub request: ${address}`);
  };
  try {
    const save = (id, allowed = true) => worker.fetch(request('PUT', {
      collection: 'pages',
      id,
      data: { title: id, body: 'Example page text' },
    }), makeEnvironment(allowed));
    assert.equal((await save('instrumentation')).status, 200);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].sha, undefined);
    assert.match(Buffer.from(writes[0].content, 'base64').toString('utf8'), /Example page text/);
    assert.equal((await save('home')).status, 200);
    assert.equal(writes[1].sha, 'existing-sha');
    assert.equal(parseFrontmatter(Buffer.from(writes[1].content, 'base64').toString('utf8')).show_text, true);
    assert.equal((await save('contact', false)).status, 403);
    assert.equal((await save('unsupported')).status, 400);
    assert.equal(writes.length, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('only administrators can remove a faculty listing without changing other files', async () => {
  const files = new Map([
    ['src/data/faculty.yaml', '- name: Example Person\n  slug: example-person\n  type: redirect\n  url: https://example.test/\n  custom: retained\n- name: Managed Lab\n  slug: managed-lab\n  type: managed\n  extra: kept\n'],
    ['src/content/labs/managed-lab/settings.yaml', 'group_name: Managed Lab\n'],
    ['public/managed-lab/uploads/photo.jpg', 'image data'],
  ]);
  const admin = makeEnvironment(true);
  admin.DB.prepare = () => ({
    bind() { return this; },
    async first() { return { id: 'admin', email: 'admin@example.test', role: 'admin', active: 1 }; },
  });
  const endpoint = '/api/admin/remove-faculty';
  const body = { slug: 'example-person', name: 'Example Person', type: 'redirect' };
  const realFetch = globalThis.fetch;
  try {
    let github = mockGitHubForFiles(files);
    globalThis.fetch = github.fetch;
    assert.equal((await worker.fetch(labRequest(endpoint, 'POST', body), makeEnvironment(true))).status, 403);
    assert.equal((await worker.fetch(labRequest(endpoint, 'POST', { ...body, slug: '../other' }), admin)).status, 400);
    assert.equal((await worker.fetch(labRequest(endpoint, 'POST', { ...body, name: 'Changed' }), admin)).status, 409);
    assert.equal((await worker.fetch(labRequest(endpoint, 'POST', { ...body, type: 'managed' }), admin)).status, 409);
    assert.equal(github.writes.length, 0);

    const response = await worker.fetch(labRequest(endpoint, 'POST', body), admin);
    assert.equal(response.status, 200);
    assert.deepEqual(github.writes.map(({ kind }) => kind), ['tree', 'commit', 'ref']);
    const updates = github.writes[0].body.tree;
    assert.equal(updates.length, 1);
    assert.equal(updates[0].path, 'src/data/faculty.yaml');
    assert.deepEqual(parse(updates[0].content), [
      { name: 'Managed Lab', slug: 'managed-lab', type: 'managed', extra: 'kept' },
    ]);

    github = mockGitHubForFiles(files, { branchChanged: true });
    globalThis.fetch = github.fetch;
    assert.equal((await worker.fetch(labRequest(endpoint, 'POST', body), admin)).status, 409);
    assert.equal(github.writes.at(-1).body.force, false);

    const single = new Map([
      ['src/data/faculty.yaml', '- name: Managed Lab\n  slug: managed-lab\n  type: managed\n'],
      ['src/content/labs/managed-lab/settings.yaml', 'group_name: Managed Lab\n'],
    ]);
    github = mockGitHubForFiles(single);
    globalThis.fetch = github.fetch;
    const removed = await worker.fetch(labRequest(endpoint, 'POST', {
      slug: 'managed-lab', name: 'Managed Lab', type: 'managed',
    }), admin);
    assert.equal(removed.status, 200);
    assert.deepEqual(parse(github.writes[0].body.tree[0].content), []);
    assert.equal(github.writes[0].body.tree.length, 1);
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
