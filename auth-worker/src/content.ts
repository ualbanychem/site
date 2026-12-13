import { parse, stringify } from 'yaml';
import { githubRequest, getInstallationToken, readRepositoryFile } from './github';

export interface FacultyRecord {
  name: string;
  slug: string;
  area?: string;
  type: 'managed' | 'redirect' | 'independent';
  url?: string;
}

interface GitHubEnvironment {
  GITHUB_APP_ID: string;
  GITHUB_INSTALLATION_ID: string;
  GITHUB_PRIVATE_KEY: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isValidSlug = (slug: string) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);

export const parseFaculty = (source: string): FacultyRecord[] => {
  const parsed: unknown = parse(source);
  if (!Array.isArray(parsed)) throw new Error('Faculty data must be a YAML list.');

  const records = parsed.map((record) => {
    if (!isRecord(record)
      || typeof record.name !== 'string'
      || typeof record.slug !== 'string'
      || !isValidSlug(record.slug)
      || !['managed', 'redirect', 'independent'].includes(String(record.type))
      || (record.area !== undefined && typeof record.area !== 'string')
      || (record.url !== undefined && typeof record.url !== 'string')) {
      throw new Error('Faculty data contains an invalid entry.');
    }

    return record as unknown as FacultyRecord;
  });

  if (new Set(records.map(({ slug }) => slug)).size !== records.length) {
    throw new Error('Faculty data contains duplicate slugs.');
  }
  return records;
};

export const serializeFaculty = (records: FacultyRecord[]) =>
  `${records.map((record) => {
    const lines = [
      `- name: ${JSON.stringify(record.name)}`,
      `  slug: ${JSON.stringify(record.slug)}`,
    ];
    if (record.area) lines.push(`  area: ${JSON.stringify(record.area)}`);
    lines.push(`  type: ${record.type}`);
    if (record.url) lines.push(`  url: ${JSON.stringify(record.url)}`);
    return lines.join('\n');
  }).join('\n')}\n`;

const parseMarkdownFile = (source: string) => {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
  if (!match) throw new Error('A Markdown file is missing valid YAML front matter.');
  const metadata: unknown = parse(match[1]);
  if (!isRecord(metadata)) throw new Error('Markdown front matter must be a YAML object.');
  return { ...metadata, body: match[2].trimEnd() };
};

const requireString = (value: unknown, field: string) => {
  if (typeof value !== 'string') throw new Error(`Content field "${field}" must be text.`);
};

const readMarkdownCollection = async (
  env: GitHubEnvironment,
  token: string,
  paths: string[],
  base: string,
) => {
  const files = paths.filter((path) => path.startsWith(`${base}/`) && path.endsWith('.md'));
  return Promise.all(files.map(async (path) => ({
    id: path.slice(base.length + 1, -3),
    ...(parseMarkdownFile(await readRepositoryFile(env, token, path))),
  })));
};

export const loadLabContent = async (
  env: GitHubEnvironment,
  slug: string,
  faculty: FacultyRecord[],
  existingToken?: string,
) => {
  const record = faculty.find((item) => item.slug === slug);
  if (!record || record.type !== 'managed') {
    throw new Error('This lab does not have a managed website.');
  }

  const token = existingToken || await getInstallationToken(env);
  const tree = await githubRequest<{ tree: Array<{ path: string; type: string }> }>(
    env,
    token,
    `/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}/git/trees/${encodeURIComponent(env.GITHUB_BRANCH)}?recursive=1`,
  );
  if (!Array.isArray(tree.tree)) throw new Error('GitHub did not return the repository file list.');

  const labRoot = `src/content/labs/${slug}`;
  const paths = tree.tree
    .filter((entry) => entry.type === 'blob')
    .map((entry) => entry.path);
  const settingsPath = `${labRoot}/settings.yaml`;
  if (!paths.includes(settingsPath)) throw new Error('This lab is missing its settings file.');

  const settings = parse(await readRepositoryFile(env, token, settingsPath));
  if (!isRecord(settings)) throw new Error('Lab settings must be a YAML object.');

  const pageFiles = paths.filter((path) =>
    path.startsWith(`${labRoot}/pages/`) && path.endsWith('.md')
  );
  const pages = await Promise.all(pageFiles.map(async (path) => ({
    id: path.slice(`${labRoot}/pages/`.length, -3),
    ...(parseMarkdownFile(await readRepositoryFile(env, token, path))),
  })));

  const people = await readMarkdownCollection(env, token, paths, `${labRoot}/people`);
  const research = await readMarkdownCollection(env, token, paths, `${labRoot}/research`);
  const publications = await readMarkdownCollection(env, token, paths, `${labRoot}/publications`);
  const news = await readMarkdownCollection(env, token, paths, `${labRoot}/news`);
  const uploads = paths
    .filter((path) => path.startsWith(`public/${slug}/uploads/`))
    .map((path) => `/${path.slice('public/'.length)}`);

  pages.forEach((page) => requireString(page.body, 'body'));
  return { faculty: record, settings, pages, people, research, publications, news, uploads };
};

export const stringifyMarkdown = (
  data: Record<string, unknown>,
  body: string,
) => {
  const frontmatter = Object.fromEntries(
    Object.entries(data).filter(([key]) => key !== 'body' && key !== 'id'),
  );
  return `---\n${stringify(frontmatter).trimEnd()}\n---\n${body.trimEnd()}\n`;
};
