import {
  ContentInputError,
  loadLabContent,
  parseFaculty,
  prepareContentFile,
  prepareUpload,
  serializeFaculty,
  type FacultyRecord,
} from './content';
import {
  getInstallationToken,
  readRepositoryFile,
  writeRepositoryFile,
} from './github';
import { addFacultySite, OnboardingError, switchToManagedSite } from './onboarding';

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
    const content = await loadLabContent(env, slug, faculty, token);
    return json(request, 200, { user: { email: user.email, role: user.role }, content });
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
      mode,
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
      if (error instanceof ApiError) {
        return json(request, error.status, { error: error.message });
      }
      throw error;
    }
  },
} satisfies { fetch(request: Request, env: Env): Promise<Response> };
