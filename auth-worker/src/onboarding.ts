import { parse, stringify } from 'yaml';
import { isValidSlug, parseFaculty, type FacultyRecord } from './content';
import { githubRequest, readRepositoryFile } from './github';

interface GitHubEnvironment {
  GITHUB_APP_ID: string;
  GITHUB_INSTALLATION_ID: string;
  GITHUB_PRIVATE_KEY: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
}

interface TreeEntry {
  path: string;
  type: string;
  mode: string;
  sha: string;
}

export class OnboardingError extends Error {}

type FacultyAction =
  | { kind: 'switch'; slug: string }
  | { kind: 'add'; person: FacultyRecord };

const updateFaculty = async (env: GitHubEnvironment, token: string, action: FacultyAction) => {
  const slug = action.kind === 'switch' ? action.slug : action.person.slug;
  if (!isValidSlug(slug)) throw new OnboardingError('Choose a valid faculty member.');

  const repo = `/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}`;
  const branch = encodeURIComponent(env.GITHUB_BRANCH);
  const ref = await githubRequest<{ object: { sha: string } }>(env, token, `${repo}/git/ref/heads/${branch}`);
  const head = ref.object.sha;
  const commit = await githubRequest<{ tree: { sha: string } }>(env, token, `${repo}/git/commits/${head}`);
  const tree = await githubRequest<{ tree: TreeEntry[]; truncated: boolean }>(
    env, token, `${repo}/git/trees/${commit.tree.sha}?recursive=1`,
  );
  if (tree.truncated || !Array.isArray(tree.tree)) {
    throw new Error('GitHub did not return the complete repository file list.');
  }

  const faculty = parseFaculty(await readRepositoryFile(env, token, 'src/data/faculty.yaml', head));
  const existing = faculty.find((entry) => entry.slug === slug);
  let person: FacultyRecord;
  if (action.kind === 'switch') {
    if (!existing || existing.type !== 'redirect') {
      throw new OnboardingError('This faculty member no longer has a redirect. Refresh the page and try again.');
    }
    const { url, ...rest } = existing;
    person = { ...rest, type: 'managed' };
  } else {
    if (existing) throw new OnboardingError('That website address is already in use. Choose another.');
    person = action.person;
  }

  const contentPrefix = 'src/content/labs/_template/';
  const publicPrefix = 'public/_template/';
  const targetContent = `src/content/labs/${slug}/`;
  const targetPublic = `public/${slug}/`;
  if (slug === 'cdn-cgi' || tree.tree.some(({ path }) =>
    path.startsWith(targetContent) || path === `public/${slug}` || path.startsWith(targetPublic)
    || path === `src/pages/${slug}` || path.startsWith(`src/pages/${slug}/`)
    || path.startsWith(`src/pages/${slug}.`),
  )) {
    throw new OnboardingError('That website address is already in use. Contact the site administrator.');
  }

  const templates = person.type === 'managed' ? tree.tree.filter((entry) =>
    entry.type === 'blob' && (entry.path.startsWith(contentPrefix) || entry.path.startsWith(publicPrefix)),
  ) : [];
  if (person.type === 'managed' && (!templates.some(({ path }) => path === `${contentPrefix}settings.yaml`)
    || !templates.some(({ path }) => path === `${contentPrefix}pages/home.md`)
    || !templates.some(({ path }) => path === `${publicPrefix}admin/index.html`))) {
    throw new Error('The managed lab template is incomplete.');
  }

  const entries = await Promise.all(templates.map(async (entry) => {
    const prefix = entry.path.startsWith(contentPrefix) ? contentPrefix : publicPrefix;
    const destination = `${prefix === contentPrefix ? targetContent : targetPublic}${entry.path.slice(prefix.length)}`;
    if (!/\.(?:md|ya?ml|html|css|js|json)$/i.test(entry.path)) {
      return { path: destination, mode: entry.mode, type: 'blob', sha: entry.sha };
    }
    let content = (await readRepositoryFile(env, token, entry.path, head)).replaceAll('_template', slug);
    if (entry.path === `${contentPrefix}settings.yaml`) {
      const settings: unknown = parse(content);
      if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
        throw new Error('The managed lab template settings are invalid.');
      }
      content = stringify({ ...settings, group_name: `${person.name} Lab`, pi: person.name });
    }
    return { path: destination, mode: entry.mode, type: 'blob', content };
  }));
  const updatedFaculty = action.kind === 'switch'
    ? faculty.map((entry) => entry.slug === slug ? person : entry)
    : [...faculty, person];
  entries.push({
    path: 'src/data/faculty.yaml',
    mode: '100644',
    type: 'blob',
    content: stringify(updatedFaculty),
  });
  const newTree = await githubRequest<{ sha: string }>(env, token, `${repo}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({ base_tree: commit.tree.sha, tree: entries }),
  });
  const newCommit = await githubRequest<{ sha: string; html_url?: string }>(env, token, `${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({
      message: action.kind === 'switch' ? `Switch ${slug} to a managed lab site` : `Add ${slug} faculty site`,
      tree: newTree.sha,
      parents: [head],
    }),
  });
  await githubRequest(env, token, `${repo}/git/refs/heads/${branch}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: newCommit.sha, force: false }),
  });
  return newCommit.html_url;
};

export const switchToManagedSite = (env: GitHubEnvironment, token: string, slug: string) =>
  updateFaculty(env, token, { kind: 'switch', slug });

export const addFacultySite = (env: GitHubEnvironment, token: string, person: FacultyRecord) =>
  updateFaculty(env, token, { kind: 'add', person });
