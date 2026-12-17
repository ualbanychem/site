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
