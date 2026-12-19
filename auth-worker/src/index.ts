import {
  ContentInputError,
  loadLabContent,
  parseContentMarkdown,
  parseFaculty,
  prepareContentFile,
  preparePeopleOrder,
  prepareUpload,
  serializeFaculty,
  type FacultyRecord,
} from './content';
import {
  getInstallationToken,
  getRepositorySnapshot,
  readRepositoryBlobs,
  readRepositoryFile,
  commitRepositoryChanges,
  commitRepositoryChangesWithHead,
  BlobScanError,
  RepositoryConflictError,
  writeRepositoryFile,
} from './github';
import { addFacultySite, OnboardingError, switchToManagedSite } from './onboarding';
import { listOrcidWorks, normalizeDoi, normalizeOrcid, normalizeTitle, OrcidError, readOrcidWork } from './orcid';
import { parse, stringify } from 'yaml';

interface DatabaseRow {
  [key: string]: unknown;
}

interface PreparedStatement {
  bind(...values: Array<string | number | null>): PreparedStatement;
  first<T = DatabaseRow>(): Promise<T | null>;
  all<T = DatabaseRow>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: { changes?: number } }>;
}

interface Database {
  prepare(query: string): PreparedStatement;
}

interface EmailBinding {
  send(message: {
    to: string;
    from: string;
    subject: string;
    text: string;
    html: string;
  }): Promise<unknown>;
}

interface Env {
  DB: Database;
  EMAIL: EmailBinding;
  OTP_PEPPER?: string;
  BOOTSTRAP_ADMIN_EMAIL?: string;
  GITHUB_APP_ID: string;
  GITHUB_INSTALLATION_ID: string;
  GITHUB_PRIVATE_KEY: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
  EMAIL_FROM: string;
}

interface UserRow extends DatabaseRow {
  id: string;
  email: string;
  role: 'admin' | 'editor';
  active: number;
}

interface SessionRow extends UserRow {
  session_id: string;
  expires_at: number;
}

class ApiError extends Error {
  readonly status: number;

  constructor(
    status: number,
    message: string,
  ) {
    super(message);
    this.status = status;
  }
}

const COOKIE_NAME = 'ualbanychem_editor_session';
const OTP_LIFETIME_SECONDS = 10 * 60;
const DEFAULT_SESSION_SECONDS = 12 * 60 * 60;
const REMEMBERED_SESSION_SECONDS = 30 * 24 * 60 * 60;
const RATE_WINDOW_SECONDS = 15 * 60;
const ALLOWED_ORIGINS = new Set([
  'https://ualbanychem.org',
  'https://www.ualbanychem.org',
  'http://localhost:4321',
  'http://127.0.0.1:4321',
]);

const randomBytes = (size: number) => crypto.getRandomValues(new Uint8Array(size));
const toBase64Url = (bytes: Uint8Array) => {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
};

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

const digest = async (value: string) =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));

const hmac = async (secret: string, value: string) => {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value))));
};

const equalConstantTime = (left: string, right: string) => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
};

const isAllowedOrigin = (origin: string | null): origin is string =>
  !!origin && ALLOWED_ORIGINS.has(origin);

const json = (
  request: Request,
  status: number,
  body: unknown,
  extraHeaders: HeadersInit = {},
) => {
  const headers = new Headers(extraHeaders);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Vary', 'Origin');
  const origin = request.headers.get('Origin');
  if (isAllowedOrigin(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Access-Control-Allow-Headers', 'Content-Type');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  }
  return new Response(JSON.stringify(body), { status, headers });
};

const cookieHeader = (token: string, maxAge?: number) =>
  `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict${maxAge ? `; Max-Age=${maxAge}` : ''}`;

const clearCookie = () =>
  `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

const getCookie = (request: Request, name: string) => {
  const cookie = request.headers.get('Cookie');
  if (!cookie) return null;
  for (const part of cookie.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return null;
};

const readJson = async (request: Request) => {
  try {
    const value: unknown = await request.json();
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new ApiError(400, 'Please submit a valid form.');
    }
    return value as Record<string, unknown>;
  } catch {
    throw new ApiError(400, 'Please submit a valid form.');
  }
};

const normalizeEmail = (value: unknown) => {
  if (typeof value !== 'string') throw new ApiError(400, 'Enter a valid email address.');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ApiError(400, 'Enter a valid email address.');
  }
  return email;
};

const getUser = (env: Env, email: string) =>
  env.DB.prepare('SELECT id, email, role, active FROM users WHERE email = ?')
    .bind(email)
    .first<UserRow>();

const getActiveUserCount = async (env: Env) => {
  const result = await env.DB.prepare('SELECT COUNT(*) AS count FROM users WHERE role = ? AND active = 1')
    .bind('admin')
    .first<{ count: number }>();
  return Number(result?.count || 0);
};

const ensureBootstrapAdmin = async (env: Env, email: string) => {
  const bootstrapEmail = env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  if (!bootstrapEmail || email !== bootstrapEmail || await getActiveUserCount(env) > 0) return;
  await env.DB.prepare(
    'INSERT OR IGNORE INTO users (id, email, role, active, created_at) VALUES (?, ?, ?, 1, ?)',
  ).bind(crypto.randomUUID(), email, 'admin', Math.floor(Date.now() / 1000)).run();
};

const checkRequestLimit = async (
  env: Env,
  key: string,
  limit: number,
  now: number,
) => {
  if (!env.OTP_PEPPER) throw new ApiError(503, 'Sign-in is not configured yet.');
  const bucketHash = await hmac(env.OTP_PEPPER, key);
  const windowStart = Math.floor(now / RATE_WINDOW_SECONDS) * RATE_WINDOW_SECONDS;
  const result = await env.DB.prepare(`
    INSERT INTO request_limits (bucket_hash, window_start, count)
    VALUES (?, ?, 1)
    ON CONFLICT(bucket_hash) DO UPDATE SET
      count = CASE
        WHEN request_limits.window_start = excluded.window_start THEN request_limits.count + 1
        ELSE 1
      END,
      window_start = excluded.window_start
    RETURNING count
  `).bind(bucketHash, windowStart).first<{ count: number }>();
  if (Number(result?.count || 0) > limit) {
    throw new ApiError(429, 'Too many sign-in requests. Please wait a little and try again.');
  }
};

const isEligibleUser = async (env: Env, user: UserRow) => {
  if (!user.active) return false;
  if (user.role === 'admin') return true;
  const assignment = await env.DB.prepare(
    'SELECT 1 AS allowed FROM lab_editors WHERE user_id = ? LIMIT 1',
  ).bind(user.id).first();
  return !!assignment;
};

const sendSignInCode = async (env: Env, email: string, code: string) => {
  await env.EMAIL.send({
    to: email,
    from: env.EMAIL_FROM,
    subject: 'Your UAlbany Chemistry editor sign-in code',
    text: `Your sign-in code is ${code}. It expires in 10 minutes. If you did not request this code, you can ignore this email.`,
    html: `<p>Your sign-in code is <strong>${code}</strong>.</p><p>It expires in 10 minutes. If you did not request this code, you can ignore this email.</p>`,
  });
};

const handleRequestCode = async (request: Request, env: Env) => {
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const now = Math.floor(Date.now() / 1000);
  if (!env.OTP_PEPPER) throw new ApiError(503, 'Sign-in is not configured yet.');
  await env.DB.prepare('DELETE FROM request_limits WHERE window_start < ?')
    .bind(now - 24 * 60 * 60)
    .run();
  await env.DB.prepare('DELETE FROM email_codes WHERE expires_at < ?')
    .bind(now - 24 * 60 * 60)
    .run();
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run();
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  await checkRequestLimit(env, `ip:${ip}`, 20, now);
  await ensureBootstrapAdmin(env, email);

  const user = await getUser(env, email);
  const responseBody = {
    ok: true,
    message: 'If that email address has editor access, a sign-in code will be sent.',
  };
  if (!user || !(await isEligibleUser(env, user))) {
    return json(request, 200, responseBody);
  }

  const recent = await env.DB.prepare(
    'SELECT COUNT(*) AS count FROM email_codes WHERE user_id = ? AND created_at >= ?',
  ).bind(user.id, now - RATE_WINDOW_SECONDS).first<{ count: number }>();
  if (Number(recent?.count || 0) >= 3) return json(request, 200, responseBody);

  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');
  const codeId = crypto.randomUUID();
  const codeHash = await hmac(env.OTP_PEPPER, `${user.id}:${code}`);
  await env.DB.prepare('UPDATE email_codes SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL')
    .bind(now, user.id)
    .run();
  await env.DB.prepare(`
    INSERT INTO email_codes (id, user_id, code_hash, expires_at, attempts, created_at)
    VALUES (?, ?, ?, ?, 0, ?)
  `).bind(codeId, user.id, codeHash, now + OTP_LIFETIME_SECONDS, now).run();

  try {
    await sendSignInCode(env, email, code);
  } catch (error) {
    console.error('Sign-in code email delivery failed:', error instanceof Error ? error.message : 'Unknown email error');
    await env.DB.prepare('UPDATE email_codes SET consumed_at = ? WHERE id = ?')
      .bind(now, codeId)
      .run();
    throw new ApiError(503, 'We could not send a sign-in code right now. Please try again later.');
  }
  return json(request, 200, responseBody);
};

const getSession = async (request: Request, env: Env) => {
  const token = getCookie(request, COOKIE_NAME);
  if (!token) return null;
  const tokenHash = await digest(token);
  const now = Math.floor(Date.now() / 1000);
  const session = await env.DB.prepare(`
    SELECT s.id AS session_id, s.expires_at, u.id, u.email, u.role, u.active
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1
  `).bind(tokenHash, now).first<SessionRow>();
  if (!session) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }
  return session;
};

const getUserLabs = async (env: Env, user: SessionRow) => {
  if (user.role === 'admin') return [];
  const result = await env.DB.prepare(
    'SELECT lab_slug FROM lab_editors WHERE user_id = ? ORDER BY lab_slug',
  ).bind(user.id).all<{ lab_slug: string }>();
  return result.results.map(({ lab_slug }) => lab_slug);
};

const handleVerifyCode = async (request: Request, env: Env) => {
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!/^\d{6}$/.test(code)) throw new ApiError(400, 'Enter the six-digit code from your email.');
  if (!env.OTP_PEPPER) throw new ApiError(503, 'Sign-in is not configured yet.');
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  await checkRequestLimit(env, `verify-ip:${ip}`, 40, Math.floor(Date.now() / 1000));

  const user = await getUser(env, email);
  if (!user || !(await isEligibleUser(env, user))) {
    throw new ApiError(400, 'That code is invalid or has expired. Request a new code and try again.');
  }

  const now = Math.floor(Date.now() / 1000);
  const challenge = await env.DB.prepare(`
    SELECT id, code_hash, expires_at, attempts
    FROM email_codes
    WHERE user_id = ? AND consumed_at IS NULL AND expires_at > ?
    ORDER BY created_at DESC LIMIT 1
  `).bind(user.id, now).first<{ id: string; code_hash: string; expires_at: number; attempts: number }>();
  if (!challenge || challenge.attempts >= 5) {
    throw new ApiError(400, 'That code is invalid or has expired. Request a new code and try again.');
  }

  const attempt = await env.DB.prepare(`
    UPDATE email_codes SET attempts = attempts + 1
    WHERE id = ? AND consumed_at IS NULL AND expires_at > ? AND attempts < 5
  `).bind(challenge.id, now).run();
  if ((attempt.meta?.changes || 0) !== 1) {
    throw new ApiError(400, 'That code is invalid or has expired. Request a new code and try again.');
  }

  const submittedHash = await hmac(env.OTP_PEPPER, `${user.id}:${code}`);
  if (!equalConstantTime(submittedHash, challenge.code_hash)) {
    throw new ApiError(400, 'That code is invalid or has expired. Request a new code and try again.');
  }

  const consumed = await env.DB.prepare(`
    UPDATE email_codes SET consumed_at = ?
    WHERE id = ? AND consumed_at IS NULL AND expires_at > ?
  `).bind(now, challenge.id, now).run();
  if ((consumed.meta?.changes || 0) !== 1) {
    throw new ApiError(400, 'That code is invalid or has expired. Request a new code and try again.');
  }

  const remember = body.remember === true;
  const lifetime = remember ? REMEMBERED_SESSION_SECONDS : DEFAULT_SESSION_SECONDS;
  const token = toBase64Url(randomBytes(32));
  const tokenHash = await digest(token);
  const expiresAt = now + lifetime;
  await env.DB.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
  ).bind(crypto.randomUUID(), user.id, tokenHash, expiresAt, now).run();

  const labs = await getUserLabs(env, { ...user, expires_at: expiresAt, session_id: '' });
  return json(request, 200, {
    user: { email: user.email, role: user.role, labs },
  }, {
    'Set-Cookie': cookieHeader(token, remember ? REMEMBERED_SESSION_SECONDS : undefined),
  });
};

const requireSession = async (request: Request, env: Env) => {
  const session = await getSession(request, env);
  if (!session) throw new ApiError(401, 'Please sign in to continue.');
  return session;
};

const requireAdmin = async (request: Request, env: Env) => {
  const session = await requireSession(request, env);
  if (session.role !== 'admin') throw new ApiError(403, 'Administrator access is required.');
  return session;
};

const requireLabEditor = async (request: Request, env: Env, slug: string) => {
  const session = await requireSession(request, env);
  if (session.role === 'admin') return session;
  const assignment = await env.DB.prepare(
    'SELECT 1 AS allowed FROM lab_editors WHERE user_id = ? AND lab_slug = ?',
  ).bind(session.id, slug).first();
  if (!assignment) throw new ApiError(403, 'You do not have editing access to this lab.');
  return session;
};

const getFaculty = async (env: Env) => {
  try {
    const token = await getInstallationToken(env);
    const source = await readRepositoryFile(env, token, 'src/data/faculty.yaml');
    return { token, source, faculty: parseFaculty(source) };
  } catch (error) {
    console.error('Faculty list could not be loaded:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The faculty list could not be loaded right now.');
  }
};

const handleAdminOverview = async (request: Request, env: Env) => {
  await requireAdmin(request, env);
  const { faculty } = await getFaculty(env);
  const result = await env.DB.prepare(`
    SELECT u.email, u.role, u.active, le.lab_slug
    FROM users u
    LEFT JOIN lab_editors le ON le.user_id = u.id
    ORDER BY u.email, le.lab_slug
  `).all<{ email: string; role: string; active: number; lab_slug: string | null }>();
  return json(request, 200, { faculty, editors: result.results });
};

const handleSetEditor = async (request: Request, env: Env) => {
  await requireAdmin(request, env);
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const role = body.role === 'admin' ? 'admin' : body.role === 'editor' ? 'editor' : null;
  if (!role) throw new ApiError(400, 'Choose an editor or administrator role.');

  let labSlug: string | null = null;
  if (role === 'editor') {
    labSlug = typeof body.labSlug === 'string' ? body.labSlug : '';
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(labSlug)) {
      throw new ApiError(400, 'Choose a valid faculty member.');
    }
    const { faculty } = await getFaculty(env);
    if (!faculty.some((record) => record.slug === labSlug && record.type === 'managed')) {
      throw new ApiError(400, 'Choose a faculty member with a managed lab site.');
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const userId = crypto.randomUUID();
  await env.DB.prepare(`
    INSERT INTO users (id, email, role, active, created_at)
    VALUES (?, ?, ?, 1, ?)
    ON CONFLICT(email) DO UPDATE SET
      active = 1,
      role = CASE WHEN users.role = 'admin' OR excluded.role = 'admin' THEN 'admin' ELSE 'editor' END
  `).bind(userId, email, role, now).run();
  const user = await getUser(env, email);
  if (!user) throw new ApiError(500, 'The account could not be saved.');

  if (role === 'editor' && labSlug) {
    await env.DB.prepare(
      'INSERT OR IGNORE INTO lab_editors (user_id, lab_slug, created_at) VALUES (?, ?, ?)',
    ).bind(user.id, labSlug, now).run();
  }
  return json(request, 200, { ok: true });
};

const handleRevokeAccess = async (request: Request, env: Env) => {
  const admin = await requireAdmin(request, env);
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const user = await getUser(env, email);
  if (!user) throw new ApiError(404, 'That account was not found.');

  if (typeof body.labSlug === 'string' && body.labSlug) {
    await env.DB.prepare('DELETE FROM lab_editors WHERE user_id = ? AND lab_slug = ?')
      .bind(user.id, body.labSlug)
      .run();
    const remaining = await env.DB.prepare(
      'SELECT 1 AS allowed FROM lab_editors WHERE user_id = ? LIMIT 1',
    ).bind(user.id).first();
    if (!remaining && user.role === 'editor') {
      await env.DB.prepare('UPDATE users SET active = 0 WHERE id = ?').bind(user.id).run();
      await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();
      await env.DB.prepare('DELETE FROM email_codes WHERE user_id = ?').bind(user.id).run();
    }
  } else {
    if (email === admin.email) {
      throw new ApiError(409, 'Ask another administrator to disable your account.');
    }
    if (user.role === 'admin') {
      const activeAdmins = await getActiveUserCount(env);
      if (activeAdmins <= 1) throw new ApiError(409, 'At least one active administrator must remain.');
    }
    await env.DB.prepare('UPDATE users SET active = 0 WHERE id = ?').bind(user.id).run();
    await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();
    await env.DB.prepare('DELETE FROM email_codes WHERE user_id = ?').bind(user.id).run();
  }
  return json(request, 200, { ok: true });
};

const validRedirectUrl = (value: unknown) => {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    if (url.hostname === 'ualbanychem.org' || url.hostname === 'www.ualbanychem.org') return null;
    return url.href;
  } catch {
    return null;
  }
};

const handleSetRedirect = async (request: Request, env: Env) => {
  await requireAdmin(request, env);
  const body = await readJson(request);
  const slug = typeof body.slug === 'string' ? body.slug : '';
  const url = validRedirectUrl(body.url);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !url) {
    throw new ApiError(400, 'Enter a valid faculty member and an http or https address.');
  }

  const { token, faculty } = await getFaculty(env);
  const index = faculty.findIndex((record) => record.slug === slug);
  if (index < 0 || faculty[index].type !== 'redirect') {
    throw new ApiError(404, 'That redirect entry was not found.');
  }
  faculty[index] = { ...faculty[index], url };

  let commitUrl: string | undefined;
  try {
    commitUrl = await writeRepositoryFile(
      env,
      token,
      'src/data/faculty.yaml',
      serializeFaculty(faculty),
      `Update ${slug} faculty redirect`,
    );
  } catch (error) {
    console.error('Faculty redirect update failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The redirect could not be saved. Please try again or contact the site administrator.');
  }
  return json(request, 200, { ok: true, commitUrl, redirectStatus: 302 });
};

const handleAddFaculty = async (request: Request, env: Env) => {
  await requireAdmin(request, env);
  const body = await readJson(request);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
  const area = typeof body.area === 'string' ? body.area.trim() : '';
  const type = body.type === 'managed' || body.type === 'redirect' ? body.type : null;
  if (!name || name.length > 200 || /[\x00-\x1f\x7f]/.test(name)
    || area.length > 200 || /[\x00-\x1f\x7f]/.test(area)
    || slug.length > 80 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !type) {
    throw new ApiError(400, 'Enter a name, a valid website address, and a site type.');
  }
  const url = type === 'redirect' ? validRedirectUrl(body.url) : null;
  if (type === 'redirect' && !url) {
    throw new ApiError(400, 'Enter a valid external http or https address.');
  }
  const person: FacultyRecord = { name, slug, type, ...(area ? { area } : {}), ...(url ? { url } : {}) };
  try {
    const token = await getInstallationToken(env);
    const commitUrl = await addFacultySite(env, token, person);
    return json(request, 200, { ok: true, commitUrl });
  } catch (error) {
    if (error instanceof OnboardingError) throw new ApiError(409, error.message);
    console.error('Faculty site creation failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The faculty site could not be confirmed. Refresh the page before trying again.');
  }
};

const handleRemoveFaculty = async (request: Request, env: Env) => {
  await requireAdmin(request, env);
  const body = await readJson(request);
  if (typeof body.slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(body.slug)
    || typeof body.name !== 'string' || !['managed', 'redirect', 'independent'].includes(String(body.type))) {
    throw new ApiError(400, 'Choose a valid faculty entry.');
  }
  try {
    const token = await getInstallationToken(env);
    const snapshot = await getRepositorySnapshot(env, token);
    const faculty = parseFaculty(await readRepositoryFile(env, token, 'src/data/faculty.yaml', snapshot.head));
    const person = faculty.find((item) => item.slug === body.slug);
    if (!person || person.name !== body.name || person.type !== body.type) {
      throw new ApiError(409, 'That faculty entry changed. Refresh the page and try again.');
    }
    const content = stringify(faculty.filter((item) => item.slug !== body.slug));
    const commitUrl = await commitRepositoryChanges(env, token, snapshot, [{
      path: 'src/data/faculty.yaml', content,
    }], `Remove ${body.slug} faculty listing`);
    return json(request, 200, { ok: true, commitUrl });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof RepositoryConflictError) throw new ApiError(409, error.message);
    console.error('Faculty listing removal failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The faculty entry could not be removed. Please try again.');
  }
};

const handleSwitchToManaged = async (request: Request, env: Env) => {
  await requireAdmin(request, env);
  const body = await readJson(request);
  const slug = typeof body.slug === 'string' ? body.slug : '';
  try {
    const token = await getInstallationToken(env);
    const commitUrl = await switchToManagedSite(env, token, slug);
    return json(request, 200, { ok: true, commitUrl });
  } catch (error) {
    if (error instanceof OnboardingError) throw new ApiError(409, error.message);
    console.error('Managed lab setup failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The managed site could not be confirmed. Refresh the page before trying again.');
  }
};

const handleLabContent = async (request: Request, env: Env, slug: string) => {
  const user = await requireLabEditor(request, env, slug);
  const { token, faculty } = await getFaculty(env);
  const lab = faculty.find((record) => record.slug === slug);
  if (!lab || lab.type !== 'managed') {
    throw new ApiError(404, 'This faculty member does not currently have a managed lab site.');
  }
  try {
    const paged = new URL(request.url).searchParams.get('paged') === '1';
    const snapshot = paged ? await getManagedLabSnapshot(env, slug, token) : undefined;
    const content = await loadLabContent(env, slug, faculty, token,
      snapshot ? { snapshot, omitPublications: true } : undefined);
    return json(request, 200, {
      user: { email: user.email, role: user.role }, content,
      ...(snapshot ? { publicationHead: snapshot.head, publicationTotal: orcidPublicationFiles(snapshot, slug).length } : {}),
    });
  } catch (error) {
    console.error('Lab content read failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'We could not load this lab’s content right now.');
  }
};

const handleSaveLabContent = async (
  request: Request,
  env: Env,
  slug: string,
  mode: 'create' | 'update',
) => {
  await requireLabEditor(request, env, slug);
  const body = await readJson(request);
  let file: ReturnType<typeof prepareContentFile>;
  try {
    file = prepareContentFile(slug, body.collection, body.id, body.data);
  } catch (error) {
    if (error instanceof ContentInputError) throw new ApiError(400, error.message);
    throw error;
  }
  if (mode === 'create' && ['settings', 'pages'].includes(String(body.collection))) {
    throw new ApiError(400, 'This content section cannot create new pages.');
  }

  const { token, faculty } = await getFaculty(env);
  const lab = faculty.find((record) => record.slug === slug);
  if (!lab || lab.type !== 'managed') {
    throw new ApiError(404, 'This faculty member does not currently have a managed lab site.');
  }
  let commitUrl: string | undefined;
  try {
    commitUrl = await writeRepositoryFile(
      env,
      token,
      file.path,
      file.content,
      file.message,
      body.collection === 'pages' ? 'upsert' : mode,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown GitHub error';
    if (message.includes('already exists') || message.includes('no longer exists')) {
      throw new ApiError(409, 'This item changed while you were editing. Reload the page and try again.');
    }
    console.error('Lab content save failed:', message);
    throw new ApiError(502, 'Your changes could not be saved. Please try again.');
  }
  return json(request, 200, {
    ok: true,
    path: file.path,
    commitUrl,
    message: 'Your change was saved. The website will update after a successful build and deployment.',
  });
};

const handleUpload = async (request: Request, env: Env, slug: string) => {
  await requireLabEditor(request, env, slug);
  const body = await readJson(request);
  let upload: ReturnType<typeof prepareUpload>;
  try {
    upload = prepareUpload(slug, body);
  } catch (error) {
    if (error instanceof ContentInputError) throw new ApiError(400, error.message);
    throw error;
  }

  const { token, faculty } = await getFaculty(env);
  const lab = faculty.find((record) => record.slug === slug);
  if (!lab || lab.type !== 'managed') {
    throw new ApiError(404, 'This faculty member does not currently have a managed lab site.');
  }
  try {
    const commitUrl = await writeRepositoryFile(
      env,
      token,
      upload.path,
      upload.content,
      `Upload image for ${slug} lab`,
      'create',
    );
    return json(request, 200, {
      ok: true,
      path: upload.publicPath,
      commitUrl,
      message: 'Image uploaded. Save the page to use it on the website.',
    });
  } catch (error) {
    console.error('Lab image upload failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The image could not be uploaded. Please try again.');
  }
};

const getManagedLabSnapshot = async (env: Env, slug: string, token: string) => {
  const snapshot = await getRepositorySnapshot(env, token);
  const faculty = parseFaculty(
    await readRepositoryFile(env, token, 'src/data/faculty.yaml', snapshot.head),
  );
  if (!faculty.some((record) => record.slug === slug && record.type === 'managed')) {
    throw new ApiError(404, 'This faculty member does not currently have a managed lab site.');
  }
  return snapshot;
};

const readPeopleAtHead = async (
  env: Env,
  token: string,
  slug: string,
  head: string,
  paths: string[],
) => {
  const base = `src/content/labs/${slug}/people`;
  const files = paths.filter((path) => {
    const relative = path.slice(`${base}/`.length);
    return path.startsWith(`${base}/`) && relative.endsWith('.md') && !relative.includes('/');
  });
  return Promise.all(files.map(async (path) => {
    const id = path.slice(`${base}/`.length, -3);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
      throw new Error(`The people entry ${path} has an invalid ID.`);
    }
    const data = parseContentMarkdown(await readRepositoryFile(env, token, path, head));
    if (typeof data.body !== 'string') throw new Error('A people entry has invalid text.');
    return { id, data, body: data.body };
  }));
};

const handlePeopleOrder = async (request: Request, env: Env, slug: string) => {
  await requireLabEditor(request, env, slug);
  const body = await readJson(request);
  let token: string;
  try {
    token = await getInstallationToken(env);
  } catch (error) {
    console.error('Lab member order token request failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The member order could not be saved right now.');
  }
  let snapshot;
  let files: ReturnType<typeof preparePeopleOrder>['files'];
  try {
    snapshot = await getManagedLabSnapshot(env, slug, token);
    const paths = snapshot.tree.filter((entry) => entry.type === 'blob').map((entry) => entry.path);
    const people = await readPeopleAtHead(env, token, slug, snapshot.head, paths);
    ({ files } = preparePeopleOrder(slug, body.ids, people));
  } catch (error) {
    if (error instanceof ContentInputError) throw new ApiError(400, error.message);
    if (error instanceof ApiError) throw error;
    console.error('Lab member order could not be prepared:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The member order could not be saved right now.');
  }
  if (files.length === 0) return json(request, 200, { ok: true, commitUrl: null });
  try {
    const commitUrl = await commitRepositoryChanges(
      env,
      token,
      snapshot,
      files,
      `Reorder ${slug} lab members`,
    );
    return json(request, 200, { ok: true, commitUrl });
  } catch (error) {
    if (error instanceof RepositoryConflictError) throw new ApiError(409, error.message);
    console.error('Lab member order commit failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The member order could not be saved. Please reload and try again.');
  }
};

// At most 30 GraphQL requests plus nine other GitHub requests leave free-plan headroom.
const photoScanBatchSize = 20;
const maxPhotoScanBatches = 30;
const maxPhotoScanBatchBytes = 1024 * 1024;

const decodeReferenceText = (source: string) => {
  let text = source.replace(/\\\//g, '/')
    .replace(/\\u([0-9a-f]{4})/gi, (_match, code: string) =>
      String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/&#(?:x([0-9a-f]+)|([0-9]+));?/gi, (_match, hexValue: string, decimal: string) =>
      String.fromCharCode(Number.parseInt(hexValue || decimal, hexValue ? 16 : 10)))
    .replace(/&sol;/gi, '/');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const decoded = text.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded.replace(/%([0-9a-f]{2})/gi, (_match, byte: string) =>
          String.fromCharCode(Number.parseInt(byte, 16)));
      }
    });
    if (decoded === text) break;
    text = decoded;
  }
  return text.toLowerCase();
};

const photoIsReferenced = async (
  env: Env,
  token: string,
  snapshot: Awaited<ReturnType<typeof getRepositorySnapshot>>,
  personPath: string,
  slug: string,
  photoPath: string,
) => {
  const basename = photoPath.slice(photoPath.lastIndexOf('/') + 1);
  const candidates = [
    basename,
    `${slug}/uploads/${basename}`,
    `/${slug}/uploads/${basename}`,
    photoPath,
  ].map((candidate) => decodeReferenceText(candidate));
  const files = snapshot.tree.filter((entry) =>
    entry.type === 'blob' && entry.path !== personPath && entry.path !== photoPath
  );
  const metadataBatchCount = Math.ceil(files.length / photoScanBatchSize);
  if (metadataBatchCount * 2 > maxPhotoScanBatches) return 'over-budget' as const;
  const textFiles: typeof files = [];
  for (let offset = 0; offset < files.length; offset += photoScanBatchSize) {
    const entries = files.slice(offset, offset + photoScanBatchSize);
    let blobs: Awaited<ReturnType<typeof readRepositoryBlobs>>;
    try {
      blobs = await readRepositoryBlobs(env, token, entries, false);
    } catch (error) {
      if (error instanceof BlobScanError) return 'unreadable' as const;
      throw error;
    }
    for (let index = 0; index < entries.length; index += 1) {
      if (!blobs[index].isBinary) {
        if (blobs[index].isTruncated) return 'unreadable' as const;
        textFiles.push(entries[index]);
      }
    }
  }
  const batches: typeof textFiles[] = [];
  let batch: typeof textFiles = [];
  let batchBytes = 0;
  for (const entry of textFiles) {
    if (!Number.isSafeInteger(entry.size) || entry.size === undefined || entry.size < 0
      || entry.size > maxPhotoScanBatchBytes) return 'over-budget' as const;
    if (batch.length === photoScanBatchSize || batchBytes + entry.size > maxPhotoScanBatchBytes) {
      batches.push(batch);
      batch = [];
      batchBytes = 0;
    }
    batch.push(entry);
    batchBytes += entry.size;
  }
  if (batch.length) batches.push(batch);
  if (metadataBatchCount + batches.length > maxPhotoScanBatches) return 'over-budget' as const;
  let referenced = false;
  for (const entries of batches) {
    let blobs: Awaited<ReturnType<typeof readRepositoryBlobs>>;
    try {
      blobs = await readRepositoryBlobs(env, token, entries, true);
    } catch (error) {
      if (error instanceof BlobScanError) return 'unreadable' as const;
      throw error;
    }
    for (const blob of blobs) {
      const normalized = decodeReferenceText(blob.text!);
      if (candidates.some((candidate) => normalized.includes(candidate))) referenced = true;
    }
  }
  return referenced ? 'referenced' as const : 'unused' as const;
};

const getExclusiveOwnLabPhoto = async (
  env: Env,
  token: string,
  snapshot: Awaited<ReturnType<typeof getRepositorySnapshot>>,
  slug: string,
  personPath: string,
  photo: unknown,
) => {
  if (typeof photo !== 'string' || !photo.startsWith(`/${slug}/uploads/`)) return { path: null };
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(new URL(photo, 'https://ualbanychem.org').pathname);
  } catch {
    return { path: null };
  }
  const segments = decodedPath.split('/');
  if (segments.length !== 4 || segments[0] !== '' || segments[1] !== slug
    || segments[2] !== 'uploads' || !segments[3] || segments[3] === '.' || segments[3] === '..') {
    return { path: null };
  }
  const path = `public/${slug}/uploads/${segments[3]}`;
  if (!snapshot.tree.some((entry) => entry.type === 'blob' && entry.path === path)) return { path: null };
  const scan = await photoIsReferenced(env, token, snapshot, personPath, slug, path);
  if (scan === 'over-budget') {
    return {
      path: null,
      preservedReason: 'The photo was kept because the repository is too large to check all references safely.',
    };
  }
  if (scan === 'unreadable') {
    return {
      path: null,
      preservedReason: 'The photo was kept because the repository reference scan was incomplete or unreadable.',
    };
  }
  return { path: scan === 'unused' ? path : null };
};

const handleDeletePerson = async (request: Request, env: Env, slug: string, id: string) => {
  await requireLabEditor(request, env, slug);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
    throw new ApiError(400, 'Choose a valid person.');
  }
  let token: string;
  try {
    token = await getInstallationToken(env);
  } catch (error) {
    console.error('Person deletion token request failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The person could not be removed right now.');
  }
  const personPath = `src/content/labs/${slug}/people/${id}.md`;
  let snapshot: Awaited<ReturnType<typeof getRepositorySnapshot>>;
  let photo: Awaited<ReturnType<typeof getExclusiveOwnLabPhoto>>;
  try {
    snapshot = await getManagedLabSnapshot(env, slug, token);
    const paths = new Set(snapshot.tree.filter((entry) => entry.type === 'blob').map((entry) => entry.path));
    if (!paths.has(personPath)) throw new ApiError(404, 'That person could not be found.');
    const person = parseContentMarkdown(await readRepositoryFile(env, token, personPath, snapshot.head));
    photo = await getExclusiveOwnLabPhoto(
      env, token, snapshot, slug, personPath, person.photo,
    );
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.error('Person deletion could not be prepared:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The person could not be removed safely. Please try again.');
  }
  const changes = [{ path: personPath, delete: true as const }];
  if (photo.path) changes.push({ path: photo.path, delete: true as const });
  try {
    const commitUrl = await commitRepositoryChanges(
      env,
      token,
      snapshot,
      changes,
      `Remove ${id} from ${slug} lab`,
    );
    return json(request, 200, {
      ok: true,
      commitUrl,
      photoDeleted: !!photo.path,
      ...(photo.preservedReason ? { photoPreservedReason: photo.preservedReason } : {}),
    });
  } catch (error) {
    if (error instanceof RepositoryConflictError) throw new ApiError(409, error.message);
    console.error('Person deletion commit failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The person could not be removed. Please reload and try again.');
  }
};

const handleDeletePublication = async (request: Request, env: Env, slug: string, id: string) => {
  await requireLabEditor(request, env, slug);
  const path = `src/content/labs/${slug}/publications/${id}.md`;
  let token: string;
  let snapshot: Awaited<ReturnType<typeof getRepositorySnapshot>>;
  try {
    token = await getInstallationToken(env);
    snapshot = await getManagedLabSnapshot(env, slug, token);
    if (!snapshot.tree.some((entry) => entry.type === 'blob' && entry.path === path)) {
      throw new ApiError(404, 'That publication could not be found.');
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.error('Publication deletion could not be prepared:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The publication could not be removed right now.');
  }
  try {
    const { commitUrl, head } = await commitRepositoryChangesWithHead(
      env, token, snapshot, [{ path, delete: true }], `Remove ${id} publication from ${slug} lab`,
    );
    return json(request, 200, { ok: true, commitUrl, head, previousHead: snapshot.head });
  } catch (error) {
    if (error instanceof RepositoryConflictError) throw new ApiError(409, error.message);
    console.error('Publication deletion commit failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The publication could not be removed. Please reload and try again.');
  }
};

const handleOrcidPreview = async (request: Request, env: Env, slug: string) => {
  await requireLabEditor(request, env, slug);
  const id = normalizeOrcid(new URL(request.url).searchParams.get('id'));
  const works = await listOrcidWorks(id);
  return json(request, 200, { orcid: id, works });
};

interface OrcidScan {
  slug: string;
  session: string;
  head: string;
  expires: number;
  offset: number;
  total: number;
  titles: string[];
  dois: string[];
  sources: string[];
}

const ORCID_SCAN_CHUNK = 40;
const ORCID_PUBLICATION_LIMIT = 2000;

const signOrcidScan = async (env: Env, scan: OrcidScan) => {
  if (!env.OTP_PEPPER) throw new ApiError(503, 'Sign-in is not configured yet.');
  const payload = JSON.stringify(scan);
  if (payload.length > 2000000) throw new ApiError(400, 'The publication list is too large to check safely. Please contact the site administrator.');
  return { payload, signature: await hmac(env.OTP_PEPPER, `orcid-scan-v1:${payload}`) };
};

const readOrcidScan = async (env: Env, value: unknown, slug: string, session: SessionRow): Promise<OrcidScan> => {
  if (!env.OTP_PEPPER) throw new ApiError(503, 'Sign-in is not configured yet.');
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'The publication check is missing. Please search and try again.');
  }
  const token = value as Record<string, unknown>;
  if (typeof token.payload !== 'string' || token.payload.length > 2000000 || typeof token.signature !== 'string'
    || !equalConstantTime(await hmac(env.OTP_PEPPER, `orcid-scan-v1:${token.payload}`), token.signature)) {
    throw new ApiError(400, 'The publication check is invalid. Please search and try again.');
  }
  const scan: OrcidScan = JSON.parse(token.payload);
  if (scan.slug !== slug || scan.session !== session.session_id || scan.expires <= Date.now()) {
    throw new ApiError(400, 'The publication check has expired. Please search and try again.');
  }
  return scan;
};

const orcidPublicationFiles = (snapshot: Awaited<ReturnType<typeof getRepositorySnapshot>>, slug: string) => {
  const base = `src/content/labs/${slug}/publications/`;
  return snapshot.tree.filter((entry) =>
    entry.type === 'blob' && entry.path.startsWith(base)
      && entry.path.slice(base.length).endsWith('.md')
      && !entry.path.slice(base.length).includes('/'));
};

const handlePublicationOrder = async (request: Request, env: Env, slug: string) => {
  await requireLabEditor(request, env, slug);
  const body = await readJson(request);
  if (typeof body.head !== 'string' || !body.head
    || !Array.isArray(body.ids)
    || body.ids.some((id: unknown) => typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))
    || new Set(body.ids).size !== body.ids.length) {
    throw new ApiError(400, 'Provide a valid publication order.');
  }
  try {
    const token = await getInstallationToken(env);
    const snapshot = await getManagedLabSnapshot(env, slug, token);
    if (snapshot.head !== body.head) {
      throw new ApiError(409, 'The website changed since it was loaded. Refresh the editor and reorder again.');
    }
    const base = `src/content/labs/${slug}/publications/`;
    const currentIds = new Set(orcidPublicationFiles(snapshot, slug).map((entry) => entry.path.slice(base.length, -3)));
    if (body.ids.length !== currentIds.size || body.ids.some((id: string) => !currentIds.has(id))) {
      throw new ApiError(400, 'The order must include every publication exactly once. Refresh and try again.');
    }
    const settingsPath = `src/content/labs/${slug}/settings.yaml`;
    const settings: unknown = parse(await readRepositoryFile(env, token, settingsPath, snapshot.head));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error('Lab settings must be a YAML object.');
    }
    const file = prepareContentFile(slug, 'settings', '', { ...settings, publication_order: body.ids });
    const { commitUrl, head } = await commitRepositoryChangesWithHead(
      env, token, snapshot, [{ path: file.path, content: file.content }], `Reorder ${slug} lab publications`,
    );
    return json(request, 200, { ok: true, commitUrl, head });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof RepositoryConflictError) throw new ApiError(409, error.message);
    if (error instanceof ContentInputError) throw new ApiError(400, error.message);
    console.error('Publication order could not be saved:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The publication order could not be saved. Please try again.');
  }
};

const handlePublicationBatch = async (request: Request, env: Env, slug: string) => {
  await requireLabEditor(request, env, slug);
  const params = new URL(request.url).searchParams;
  const expectedHead = params.get('head');
  const rawOffset = params.get('offset');
  if (!expectedHead || !rawOffset || !/^(?:0|[1-9]\d*)$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset))) {
    throw new ApiError(400, 'The publication list request is invalid. Refresh and try again.');
  }
  const offset = Number(rawOffset);
  try {
    const token = await getInstallationToken(env);
    const snapshot = await getManagedLabSnapshot(env, slug, token);
    if (snapshot.head !== expectedHead) {
      throw new ApiError(409, 'The website changed while loading publications. Refresh and try again.');
    }
    const files = orcidPublicationFiles(snapshot, slug);
    if (offset > files.length) throw new ApiError(400, 'The publication list request is invalid. Refresh and try again.');
    const chunk = files.slice(offset, offset + ORCID_SCAN_CHUNK);
    const publications: Array<Record<string, unknown> & { body: string }> = [];
    for (let index = 0; index < chunk.length; index += 20) {
      const entries = chunk.slice(index, index + 20);
      const blobs = await readRepositoryBlobs(env, token, entries, true);
      entries.forEach((entry, item) => publications.push({
        id: entry.path.slice(`src/content/labs/${slug}/publications/`.length, -3),
        ...parseContentMarkdown(blobs[item].text!),
      }));
    }
    return json(request, 200, { publications, next: offset + chunk.length, total: files.length });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.error('Publication batch read failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'Publications could not be loaded safely. Refresh and try again.');
  }
};

const handleOrcidScan = async (request: Request, env: Env, slug: string) => {
  const session = await requireLabEditor(request, env, slug);
  const body = await readJson(request);
  const previous = body.scan ? await readOrcidScan(env, body.scan, slug, session) : null;
  try {
    const token = await getInstallationToken(env);
    const snapshot = await getManagedLabSnapshot(env, slug, token);
    if (previous && previous.head !== snapshot.head) {
      throw new ApiError(409, 'The website changed while checking publications. Please search and try again.');
    }
    const files = orcidPublicationFiles(snapshot, slug);
    if (files.length > ORCID_PUBLICATION_LIMIT) {
      throw new ApiError(400, 'This lab has more than 2,000 publications, too many to check safely. Please contact the site administrator.');
    }
    const scan: OrcidScan = previous || {
      slug, session: session.session_id, head: snapshot.head, expires: Date.now() + 12 * 60 * 60 * 1000,
      offset: 0, total: files.length, titles: [], dois: [], sources: [],
    };
    const chunk = files.slice(scan.offset, scan.offset + ORCID_SCAN_CHUNK);
    for (let offset = 0; offset < chunk.length; offset += 20) {
      const blobs = await readRepositoryBlobs(env, token, chunk.slice(offset, offset + 20), true);
      for (const blob of blobs) {
        const item = parseContentMarkdown(blob.text!);
        const title = normalizeTitle(item.title);
        const doi = normalizeDoi(item.doi);
        if (title) scan.titles.push(title);
        if (doi) scan.dois.push(doi);
        if (typeof item.orcid_work === 'string' && item.orcid_work) scan.sources.push(item.orcid_work);
      }
    }
    scan.offset += chunk.length;
    return json(request, 200, { scan: await signOrcidScan(env, scan), checked: scan.offset, total: scan.total });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.error('ORCID publication scan failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'Existing publications could not be checked safely. Please try again.');
  }
};

const handleOrcidImport = async (request: Request, env: Env, slug: string) => {
  const session = await requireLabEditor(request, env, slug);
  const body = await readJson(request);
  const scan = body.scan ? await readOrcidScan(env, body.scan, slug, session) : null;
  if (scan && scan.offset !== scan.total) {
    throw new ApiError(400, 'The publication check is incomplete. Please search and try again.');
  }
  const orcid = normalizeOrcid(body.orcid);
  if (!Array.isArray(body.works) || body.works.length === 0 || body.works.length > 15
    || body.works.some((id: unknown) => typeof id !== 'string' || !/^[1-9]\d{0,14}$/.test(id))
    || new Set(body.works).size !== body.works.length) {
    throw new ApiError(400, 'Choose between 1 and 15 different publications to import.');
  }
  const ids: string[] = body.works;
  const previews = await listOrcidWorks(orcid);
  const selected = ids.map((id) => previews.find((work) => work.id === id));
  if (selected.some((work) => !work)) {
    throw new ApiError(400, 'An ORCID publication is no longer available. Search again before importing.');
  }
  const works: Awaited<ReturnType<typeof readOrcidWork>>[] = [];
  for (let offset = 0; offset < ids.length; offset += 4) {
    works.push(...await Promise.all(ids.slice(offset, offset + 4).map((id) => readOrcidWork(orcid, id))));
  }
  let token: string;
  let snapshot: Awaited<ReturnType<typeof getRepositorySnapshot>>;
  const existing: Array<Record<string, unknown> & { body: string }> = [];
  const base = `src/content/labs/${slug}/publications/`;
  try {
    token = await getInstallationToken(env);
    snapshot = await getManagedLabSnapshot(env, slug, token);
    if (scan) {
      if (scan.head !== snapshot.head) {
        throw new ApiError(409, 'The website changed while checking publications. Please search and try again.');
      }
    } else {
      const files = orcidPublicationFiles(snapshot, slug);
      if (Math.ceil(files.length / 20) + ids.length > 36) {
        throw new ApiError(400, 'There are too many existing publications to check safely in one import. Please contact the site administrator.');
      }
      for (let offset = 0; offset < files.length; offset += 20) {
        const blobs = await readRepositoryBlobs(env, token, files.slice(offset, offset + 20), true);
        existing.push(...blobs.map((blob) => parseContentMarkdown(blob.text!)));
      }
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.error('ORCID import could not check existing publications:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'Existing publications could not be checked safely. Please try again.');
  }
  const seenDoi = new Set(scan?.dois || existing.map((item) => normalizeDoi(item.doi)).filter(Boolean));
  const seenTitles = new Set(scan?.titles || existing.map((item) => normalizeTitle(item.title)).filter(Boolean));
  const seenSources = new Set(scan?.sources || existing.map((item) => item.orcid_work).filter((value): value is string => typeof value === 'string'));
  const paths = new Set(snapshot.tree.map((entry) => entry.path));
  const files: Array<{ path: string; content: string }> = [];
  const importedTitles: string[] = [];
  const skipped: string[] = [];
  let missingAuthors = 0;
  let omittedUrls = 0;
  for (let index = 0; index < works.length; index += 1) {
    const work = works[index];
    const source = `${orcid}/${ids[index]}`;
    const fullTitle = work.title || selected[index]?.title || '';
    const title = normalizeTitle(fullTitle);
    const doi = normalizeDoi(work.doi || selected[index]?.doi);
    const previewTitle = normalizeTitle(selected[index]?.title);
    const fileId = `orcid-${orcid.replaceAll('-', '').toLowerCase()}-${ids[index]}`;
    const path = `${base}${fileId}.md`;
    if (!title) throw new ApiError(400, 'An ORCID publication has no title. It cannot be imported.');
    if ((doi && seenDoi.has(doi)) || seenTitles.has(title) || (previewTitle && seenTitles.has(previewTitle))
      || seenSources.has(source) || paths.has(path)) {
      skipped.push(fullTitle);
      continue;
    }
    if (scan && scan.total + files.length >= ORCID_PUBLICATION_LIMIT) {
      throw new ApiError(400, 'Importing more than 2,000 publications cannot be checked safely. Please contact the site administrator.');
    }
    try {
      const file = prepareContentFile(slug, 'publications', fileId, {
        ...work, title: fullTitle, doi, journal: work.journal || selected[index]?.journal || '',
        year: work.year || selected[index]?.year || '', orcid_work: source, body: '',
      });
      files.push({ path: file.path, content: file.content });
    } catch (error) {
      if (error instanceof ContentInputError) throw new ApiError(400, `Cannot import “${fullTitle}”: ${error.message}`);
      throw error;
    }
    if (doi) seenDoi.add(doi);
    seenTitles.add(title);
    if (previewTitle) seenTitles.add(previewTitle);
    seenSources.add(source);
    importedTitles.push(title);
    if (work.missingAuthors) missingAuthors += 1;
    if (work.omittedUrl) omittedUrls += 1;
  }
  if (!files.length) return json(request, 200, { imported: 0, skipped, missingAuthors, omittedUrls, ...(scan ? { scan: body.scan } : {}) });
  try {
    const { commitUrl, head } = await commitRepositoryChangesWithHead(env, token, snapshot, files, `Import ORCID publications for ${slug} lab`);
    if (scan) {
      scan.head = head;
      scan.total += files.length;
      scan.offset = scan.total;
      scan.titles = [...new Set([...scan.titles, ...importedTitles])];
      scan.dois = [...seenDoi];
      scan.sources = [...seenSources];
    }
    return json(request, 200, { imported: files.length, skipped, missingAuthors, omittedUrls, commitUrl, ...(scan ? { scan: await signOrcidScan(env, scan) } : {}) });
  } catch (error) {
    if (error instanceof RepositoryConflictError) throw new ApiError(409, error.message);
    console.error('ORCID import commit failed:', error instanceof Error ? error.message : 'Unknown GitHub error');
    throw new ApiError(502, 'The publications could not be imported. Please reload and try again.');
  }
};

const route = async (request: Request, env: Env) => {
  const { pathname } = new URL(request.url);
  const method = request.method.toUpperCase();

  if (method === 'GET' && pathname === '/health') {
    return json(request, 200, { ok: true });
  }
  if (method === 'POST' && pathname === '/api/auth/request-code') {
    return handleRequestCode(request, env);
  }
  if (method === 'POST' && pathname === '/api/auth/verify-code') {
    return handleVerifyCode(request, env);
  }
  if (method === 'GET' && pathname === '/api/session') {
    const user = await getSession(request, env);
    if (!user) return json(request, 401, { error: 'Please sign in to continue.' });
    return json(request, 200, {
      user: { email: user.email, role: user.role, labs: await getUserLabs(env, user) },
    });
  }
  if (method === 'POST' && pathname === '/api/auth/logout') {
    const token = getCookie(request, COOKIE_NAME);
    if (token) {
      await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?')
        .bind(await digest(token))
        .run();
    }
    return json(request, 200, { ok: true }, { 'Set-Cookie': clearCookie() });
  }
  if (method === 'GET' && pathname === '/api/admin/overview') {
    return handleAdminOverview(request, env);
  }
  if (method === 'POST' && pathname === '/api/admin/editors') {
    return handleSetEditor(request, env);
  }
  if (method === 'POST' && pathname === '/api/admin/revoke') {
    return handleRevokeAccess(request, env);
  }
  if (method === 'POST' && pathname === '/api/admin/redirect') {
    return handleSetRedirect(request, env);
  }
  if (method === 'POST' && pathname === '/api/admin/faculty') {
    return handleAddFaculty(request, env);
  }
  if (method === 'POST' && pathname === '/api/admin/remove-faculty') {
    return handleRemoveFaculty(request, env);
  }
  if (method === 'POST' && pathname === '/api/admin/managed-site') {
    return handleSwitchToManaged(request, env);
  }
  const labMatch = pathname.match(/^\/api\/labs\/([a-z0-9]+(?:-[a-z0-9]+)*)$/);
  if (method === 'GET' && labMatch) return handleLabContent(request, env, labMatch[1]);
  if (['POST', 'PUT'].includes(method) && labMatch) {
    return handleSaveLabContent(request, env, labMatch[1], method === 'POST' ? 'create' : 'update');
  }
  const uploadMatch = pathname.match(/^\/api\/labs\/([a-z0-9]+(?:-[a-z0-9]+)*)\/uploads$/);
  if (method === 'POST' && uploadMatch) return handleUpload(request, env, uploadMatch[1]);
  const peopleOrderMatch = pathname.match(/^\/api\/labs\/([a-z0-9]+(?:-[a-z0-9]+)*)\/people\/order$/);
  if (method === 'PUT' && peopleOrderMatch) return handlePeopleOrder(request, env, peopleOrderMatch[1]);
  const personMatch = pathname.match(/^\/api\/labs\/([a-z0-9]+(?:-[a-z0-9]+)*)\/people\/([a-z0-9]+(?:-[a-z0-9]+)*)$/);
  if (method === 'DELETE' && personMatch) {
    return handleDeletePerson(request, env, personMatch[1], personMatch[2]);
  }
  const publicationBatchMatch = pathname.match(/^\/api\/labs\/([a-z0-9]+(?:-[a-z0-9]+)*)\/publications\/batch$/);
  if (method === 'GET' && publicationBatchMatch) return handlePublicationBatch(request, env, publicationBatchMatch[1]);
  const publicationOrderMatch = pathname.match(/^\/api\/labs\/([a-z0-9]+(?:-[a-z0-9]+)*)\/publications\/order$/);
  if (method === 'PUT' && publicationOrderMatch) return handlePublicationOrder(request, env, publicationOrderMatch[1]);
  const publicationMatch = pathname.match(/^\/api\/labs\/([a-z0-9]+(?:-[a-z0-9]+)*)\/publications\/([a-z0-9]+(?:-[a-z0-9]+)*)$/);
  if (method === 'DELETE' && publicationMatch) {
    return handleDeletePublication(request, env, publicationMatch[1], publicationMatch[2]);
  }
  const orcidScanMatch = pathname.match(/^\/api\/labs\/([a-z0-9]+(?:-[a-z0-9]+)*)\/orcid\/scan$/);
  if (method === 'POST' && orcidScanMatch) return handleOrcidScan(request, env, orcidScanMatch[1]);
  const orcidMatch = pathname.match(/^\/api\/labs\/([a-z0-9]+(?:-[a-z0-9]+)*)\/orcid$/);
  if (method === 'GET' && orcidMatch) return handleOrcidPreview(request, env, orcidMatch[1]);
  if (method === 'POST' && orcidMatch) return handleOrcidImport(request, env, orcidMatch[1]);
  return json(request, 404, { error: 'This editor service page was not found.' });
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get('Origin');
    if (!isAllowedOrigin(origin)) {
      return new Response('Forbidden', { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Max-Age': '600',
          Vary: 'Origin',
        },
      });
    }

    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof ApiError || error instanceof OrcidError) {
        return json(request, error.status, { error: error.message });
      }
      throw error;
    }
  },
} satisfies { fetch(request: Request, env: Env): Promise<Response> };
