interface GitHubEnvironment {
  GITHUB_APP_ID: string;
  GITHUB_INSTALLATION_ID: string;
  GITHUB_PRIVATE_KEY: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
}

interface GitHubFile {
  sha?: string;
  content: string;
}

type WriteMode = 'create' | 'update' | 'upsert';

export interface RepositoryTreeEntry {
  path: string;
  type: string;
  mode: string;
  sha: string;
  size?: number;
}

export interface RepositorySnapshot {
  head: string;
  treeSha: string;
  tree: RepositoryTreeEntry[];
}

export interface RepositoryChange {
  path: string;
  content?: string;
  delete?: true;
}

export class RepositoryConflictError extends Error {}
export class BlobScanError extends Error {}

const encodeBase64Url = (value: string | Uint8Array) => {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
};

const decodeBase64 = (value: string) => {
  const binary = atob(value.replace(/\s/g, ''));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};

const derValue = (tag: number, value: Uint8Array) => {
  const length: number[] = [];
  if (value.length < 128) {
    length.push(value.length);
  } else {
    const bytes: number[] = [];
    let remaining = value.length;
    while (remaining > 0) {
      bytes.unshift(remaining & 0xff);
      remaining >>>= 8;
    }
    length.push(0x80 | bytes.length, ...bytes);
  }
  return Uint8Array.from([tag, ...length, ...value]);
};

const concatenate = (...parts: Uint8Array[]) => {
  const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
};

const wrapPkcs1PrivateKey = (pkcs1: Uint8Array) => {
  const version = Uint8Array.from([0x02, 0x01, 0x00]);
  const algorithm = derValue(0x30, Uint8Array.from([
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
    0x05, 0x00,
  ]));
  const privateKey = derValue(0x04, pkcs1);
  return derValue(0x30, concatenate(version, algorithm, privateKey));
};

const encodeBase64 = (value: string | Uint8Array) => {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
};

const getAppJwt = async (env: GitHubEnvironment) => {
  if (!env.GITHUB_APP_ID || !env.GITHUB_PRIVATE_KEY || !env.GITHUB_INSTALLATION_ID) {
    throw new Error('GitHub App credentials are not configured.');
  }

  const isPkcs1 = env.GITHUB_PRIVATE_KEY.includes('BEGIN RSA PRIVATE KEY');
  const pem = env.GITHUB_PRIVATE_KEY
    .replace(/-----BEGIN RSA PRIVATE KEY-----/g, '')
    .replace(/-----END RSA PRIVATE KEY-----/g, '')
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s/g, '');
  const encodedKey = decodeBase64(pem);
  const key = await crypto.subtle.importKey(
    'pkcs8',
    isPkcs1 ? wrapPkcs1PrivateKey(encodedKey) : encodedKey,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const now = Math.floor(Date.now() / 1000);
  const header = encodeBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = encodeBase64Url(JSON.stringify({
    iat: now - 60,
    exp: now + 540,
    iss: env.GITHUB_APP_ID,
  }));
  const unsigned = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${encodeBase64Url(new Uint8Array(signature))}`;
};

export const getInstallationToken = async (env: GitHubEnvironment) => {
  const jwt = await getAppJwt(env);
  const response = await fetch(
    `https://api.github.com/app/installations/${encodeURIComponent(env.GITHUB_INSTALLATION_ID)}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${jwt}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'ualbanychem-site-editor',
      },
    },
  );
  if (!response.ok) {
    throw new Error(`GitHub App token request failed (${response.status}).`);
  }
  const result = await response.json() as { token?: string };
  if (!result.token) {
    throw new Error('GitHub App token response did not contain a token.');
  }
  return result.token;
};

export const githubRequest = async <T>(
  env: GitHubEnvironment,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<T> => {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/vnd.github+json');
  headers.set('Authorization', `Bearer ${token}`);
  headers.set('X-GitHub-Api-Version', '2022-11-28');
  headers.set('User-Agent', 'ualbanychem-site-editor');
  if (init.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers,
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitHub request failed (${response.status}): ${body.slice(0, 300)}`);
  }
  return response.json() as Promise<T>;
};

const repositoryApiPath = (env: GitHubEnvironment) =>
  `/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}`;

export const getRepositorySnapshot = async (
  env: GitHubEnvironment,
  token: string,
): Promise<RepositorySnapshot> => {
  const repo = repositoryApiPath(env);
  const branch = encodeURIComponent(env.GITHUB_BRANCH);
  const ref = await githubRequest<{ object?: { sha?: string } }>(
    env, token, `${repo}/git/ref/heads/${branch}`,
  );
  const head = ref.object?.sha;
  if (!head) throw new Error('GitHub did not return the current branch head.');
  const commit = await githubRequest<{ tree?: { sha?: string } }>(
    env, token, `${repo}/git/commits/${encodeURIComponent(head)}`,
  );
  const treeSha = commit.tree?.sha;
  if (!treeSha) throw new Error('GitHub did not return the current commit tree.');
  const tree = await githubRequest<{ tree?: RepositoryTreeEntry[]; truncated?: boolean }>(
    env, token, `${repo}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
  );
  if (tree.truncated !== false || !Array.isArray(tree.tree)
    || tree.tree.some((entry) => !entry || typeof entry.path !== 'string'
      || typeof entry.type !== 'string' || typeof entry.sha !== 'string')) {
    throw new Error('GitHub did not return the complete repository file list.');
  }
  return { head, treeSha, tree: tree.tree };
};

export const readRepositoryBlobs = async (
  env: GitHubEnvironment,
  token: string,
  entries: RepositoryTreeEntry[],
  includeText: boolean,
) => {
  const declarations = entries.map((_entry, index) => `$sha${index}: String!`).join(', ');
  const selections = entries.map((_entry, index) =>
    `blob${index}: object(expression: $sha${index}) { ... on Blob { oid byteSize isBinary isTruncated${includeText ? ' text' : ''} } }`,
  ).join('\n');
  const variables: Record<string, string> = { owner: env.GITHUB_OWNER, name: env.GITHUB_REPO };
  entries.forEach((entry, index) => { variables[`sha${index}`] = entry.sha; });
  let result: {
    errors?: unknown;
    data?: { repository?: Record<string, unknown> | null } | null;
  };
  try {
    result = await githubRequest(env, token, '/graphql', {
      method: 'POST',
      body: JSON.stringify({
        query: `query($owner: String!, $name: String!, ${declarations}) {
          repository(owner: $owner, name: $name) { ${selections} }
        }`,
        variables,
      }),
    });
  } catch {
    throw new BlobScanError('GitHub could not complete the photo reference scan.');
  }
  if (!result || (result.errors !== undefined
    && (!Array.isArray(result.errors) || result.errors.length > 0))
    || !result.data?.repository) {
    throw new BlobScanError('GitHub could not complete the photo reference scan.');
  }
  return entries.map((entry, index) => {
    const value = result.data!.repository![`blob${index}`];
    if (typeof value !== 'object' || value === null) {
      throw new BlobScanError('A tracked file could not be read for the photo reference scan.');
    }
    const blob = value as Record<string, unknown>;
    if (blob.oid !== entry.sha || typeof blob.isBinary !== 'boolean'
      || typeof blob.byteSize !== 'number'
      || !Number.isSafeInteger(blob.byteSize) || blob.byteSize < 0
      || blob.byteSize !== entry.size || typeof blob.isTruncated !== 'boolean') {
      throw new BlobScanError('A tracked file was unreadable or truncated during the photo reference scan.');
    }
    if (includeText && (blob.isBinary !== false || blob.isTruncated !== false
      || typeof blob.text !== 'string'
      || new TextEncoder().encode(blob.text).byteLength !== blob.byteSize)) {
      throw new BlobScanError('A tracked file was unreadable or truncated during the photo reference scan.');
    }
    return { isBinary: blob.isBinary, isTruncated: blob.isTruncated, text: blob.text as string | undefined };
  });
};

export const commitRepositoryChangesWithHead = async (
  env: GitHubEnvironment,
  token: string,
  snapshot: RepositorySnapshot,
  changes: RepositoryChange[],
  message: string,
) => {
  if (changes.length === 0) throw new Error('There are no repository changes to commit.');
  const repo = repositoryApiPath(env);
  const branch = encodeURIComponent(env.GITHUB_BRANCH);
  const tree = await githubRequest<{ sha?: string }>(env, token, `${repo}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({
      base_tree: snapshot.treeSha,
      tree: changes.map((change) => change.delete
        ? { path: change.path, mode: '100644', type: 'blob', sha: null }
        : { path: change.path, mode: '100644', type: 'blob', content: change.content }),
    }),
  });
  if (!tree.sha) throw new Error('GitHub did not return the updated tree.');
  const commit = await githubRequest<{ sha?: string; html_url?: string }>(
    env, token, `${repo}/git/commits`, {
      method: 'POST',
      body: JSON.stringify({
        message,
        tree: tree.sha,
        parents: [snapshot.head],
      }),
    },
  );
  if (!commit.sha) throw new Error('GitHub did not return the new commit.');
  try {
    await githubRequest(env, token, `${repo}/git/refs/heads/${branch}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha, force: false }),
    });
  } catch (error) {
    if (error instanceof Error
      && (/GitHub request failed \((?:409|422)\)/.test(error.message)
        || /fast.forward/i.test(error.message))) {
      throw new RepositoryConflictError('The repository changed while saving. Reload and try again.');
    }
    throw error;
  }
  return { commitUrl: commit.html_url, head: commit.sha };
};

export const commitRepositoryChanges = async (...args: Parameters<typeof commitRepositoryChangesWithHead>) =>
  (await commitRepositoryChangesWithHead(...args)).commitUrl;

const repositoryPath = (env: GitHubEnvironment, filePath: string) =>
  `/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}/contents/${filePath
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;

export const readRepositoryFile = async (
  env: GitHubEnvironment,
  token: string,
  filePath: string,
  ref = env.GITHUB_BRANCH,
) => {
  const result = await githubRequest<GitHubFile>(
    env,
    token,
    `${repositoryPath(env, filePath)}?ref=${encodeURIComponent(ref)}`,
  );
  if (!result.content) throw new Error(`GitHub did not return file content for ${filePath}.`);
  return new TextDecoder().decode(decodeBase64(result.content));
};

export const writeRepositoryFile = async (
  env: GitHubEnvironment,
  token: string,
  filePath: string,
  content: string | Uint8Array,
  message: string,
  mode: WriteMode = 'upsert',
) => {
  const apiPath = repositoryPath(env, filePath);
  let sha: string | undefined;
  const existing = await fetch(
    `https://api.github.com${apiPath}?ref=${encodeURIComponent(env.GITHUB_BRANCH)}`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'ualbanychem-site-editor',
      },
    },
  );
  if (existing.ok) {
    const file = await existing.json() as GitHubFile;
    sha = file.sha;
    if (mode === 'create') throw new Error('A file with that name already exists.');
  } else if (existing.status !== 404) {
    throw new Error(`Could not check the current version of ${filePath} (${existing.status}).`);
  } else if (mode === 'update') {
    throw new Error('The file no longer exists. Reload the editor and try again.');
  }

  const result = await githubRequest<{ commit?: { html_url?: string } }>(
    env,
    token,
    apiPath,
    {
      method: 'PUT',
      body: JSON.stringify({
        message,
        content: encodeBase64(content),
        branch: env.GITHUB_BRANCH,
        ...(sha ? { sha } : {}),
      }),
    },
  );
  return result.commit?.html_url;
};

export const deleteRepositoryFile = async (
  env: GitHubEnvironment,
  token: string,
  filePath: string,
  message: string,
) => {
  const apiPath = repositoryPath(env, filePath);
  const existing = await githubRequest<GitHubFile>(
    env,
    token,
    `${apiPath}?ref=${encodeURIComponent(env.GITHUB_BRANCH)}`,
  );
  if (!existing.sha) throw new Error(`GitHub did not return a file version for ${filePath}.`);
  const result = await githubRequest<{ commit?: { html_url?: string } }>(
    env,
    token,
    apiPath,
    {
      method: 'DELETE',
      body: JSON.stringify({
        message,
        sha: existing.sha,
        branch: env.GITHUB_BRANCH,
      }),
    },
  );
  return result.commit?.html_url;
};
