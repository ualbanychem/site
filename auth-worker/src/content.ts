import { parse, stringify } from 'yaml';
import { githubRequest, getInstallationToken, readRepositoryFile, type RepositorySnapshot } from './github';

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

const parseMarkdownFile = (source: string): Record<string, unknown> & { body: string } => {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
  if (!match) throw new Error('A Markdown file is missing valid YAML front matter.');
  const metadata: unknown = parse(match[1]);
  if (!isRecord(metadata)) throw new Error('Markdown front matter must be a YAML object.');
  return { ...metadata, body: match[2].trimEnd() };
};

export const parseContentMarkdown = parseMarkdownFile;

const requireString = (value: unknown, field: string) => {
  if (typeof value !== 'string') throw new Error(`Content field "${field}" must be text.`);
};

const readMarkdownCollection = async (
  env: GitHubEnvironment,
  token: string,
  paths: string[],
  base: string,
  ref?: string,
) => {
  const files = paths.filter((path) => path.startsWith(`${base}/`) && path.endsWith('.md'));
  return Promise.all(files.map(async (path) => ({
    id: path.slice(base.length + 1, -3),
    ...(parseMarkdownFile(await readRepositoryFile(env, token, path, ref))),
  })));
};

export const loadLabContent = async (
  env: GitHubEnvironment,
  slug: string,
  faculty: FacultyRecord[],
  existingToken?: string,
  options?: { snapshot: RepositorySnapshot; omitPublications: boolean },
) => {
  const record = faculty.find((item) => item.slug === slug);
  if (!record || record.type !== 'managed') {
    throw new Error('This lab does not have a managed website.');
  }

  const token = existingToken || await getInstallationToken(env);
  const tree = options?.snapshot || await githubRequest<{ tree: Array<{ path: string; type: string }> }>(
    env, token,
    `/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}/git/trees/${encodeURIComponent(env.GITHUB_BRANCH)}?recursive=1`,
  );
  if (!Array.isArray(tree.tree)) throw new Error('GitHub did not return the repository file list.');

  const labRoot = `src/content/labs/${slug}`;
  const paths = tree.tree
    .filter((entry) => entry.type === 'blob')
    .map((entry) => entry.path);
  const settingsPath = `${labRoot}/settings.yaml`;
  if (!paths.includes(settingsPath)) throw new Error('This lab is missing its settings file.');

  const ref = options?.snapshot.head;
  const settings = parse(await readRepositoryFile(env, token, settingsPath, ref));
  if (!isRecord(settings)) throw new Error('Lab settings must be a YAML object.');

  const pageFiles = paths.filter((path) =>
    path.startsWith(`${labRoot}/pages/`) && path.endsWith('.md')
  );
  const pages = await Promise.all(pageFiles.map(async (path) => ({
    id: path.slice(`${labRoot}/pages/`.length, -3),
    ...(parseMarkdownFile(await readRepositoryFile(env, token, path, ref))),
  })));

  const people = await readMarkdownCollection(env, token, paths, `${labRoot}/people`, ref);
  const research = await readMarkdownCollection(env, token, paths, `${labRoot}/research`, ref);
  const publications = options?.omitPublications ? [] : await readMarkdownCollection(env, token, paths, `${labRoot}/publications`, ref);
  const news = await readMarkdownCollection(env, token, paths, `${labRoot}/news`, ref);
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

export class ContentInputError extends Error {}

const peopleSectionIds = new Set(['professor', 'postdoctoral', 'phd', 'ms', 'graduate', 'bs', 'technician']);
const pageIds = new Set(['home', 'join', 'contact', 'facilities', 'instrumentation', 'teaching']);
const themes = new Set([
  'feldblyum',
  'mosaic',
  'celestial',
  'take2',
  'wendlandt',
  'wanglab',
  'chakraborty',
]);
const navigationKeys = new Set([
  'home',
  'research',
  'facilities',
  'instrumentation',
  'people',
  'publications',
  'teaching',
  'news',
  'join',
  'contact',
]);
const pageNameKeys = new Set([
  'home',
  'research',
  'people',
  'publications',
  'instrumentation',
  'join',
  'news',
  'contact',
  'teaching',
]);

const fail = (message: string): never => {
  throw new ContentInputError(message);
};

const text = (
  value: unknown,
  field: string,
  options: { required?: boolean; maximum?: number } = {},
) => {
  if (typeof value !== 'string') {
    if (!options.required && value === undefined) return undefined;
    return fail(`${field} must be text.`);
  }
  const result = value.trim();
  if (options.required && !result) return fail(`${field} is required.`);
  if (result.length > (options.maximum || 20_000)) return fail(`${field} is too long.`);
  return result;
};

const optionalStringFields = (
  data: Record<string, unknown>,
  fields: string[],
  maximum = 500,
) => Object.fromEntries(fields.flatMap((field) => {
  const value = text(data[field], field, { maximum });
  return value === undefined || value === '' ? [] : [[field, value]];
}));

const validateWebUrl = (value: unknown, field: string, maximum = 2048) => {
  const address = text(value, field, { required: true, maximum }) as string;
  if (address.startsWith('/')) {
    const path = address.split(/[?#]/, 1)[0];
    if (address.startsWith('//') || address.includes('\\') || /%(?:2e|2f|5c)/i.test(address)
      || path.split('/').some((segment) => segment === '.' || segment === '..')) {
      return fail(`${field} must be a safe relative path or an http or https address.`);
    }
    return address;
  }
  try {
    const url = new URL(address);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Unsupported address');
    }
    return url.href;
  } catch {
    return fail(`${field} must be a relative path or an http or https address.`);
  }
};

const validateImagePath = (slug: string, value: unknown, field: string, maximum = 2048) => {
  const image = text(value, field, { maximum });
  if (image === undefined || image === '') return '';
  if (image.startsWith(`/${slug}/uploads/`)) {
    if (/%(?:2e|2f|5c)/i.test(image) || image.includes('\\')) {
      return fail(`${field} must stay inside this lab's uploads folder.`);
    }
    try {
      const url = new URL(image, 'https://ualbanychem.org');
      if (url.pathname.startsWith(`/${slug}/uploads/`)) return image;
    } catch {
      return fail(`${field} must be a safe image path.`);
    }
    return fail(`${field} must stay inside this lab's uploads folder.`);
  }
  return validateWebUrl(image, field, maximum);
};

const record = (value: unknown, field: string) => {
  if (!isRecord(value)) return fail(`${field} must be an object.`);
  return value;
};

const validDate = (value: unknown) => {
  const date = text(value, 'Date', { required: true, maximum: 10 }) as string;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)
    || Number.isNaN(parsed.getTime())
    || parsed.toISOString().slice(0, 10) !== date) {
    return fail('Date must use the YYYY-MM-DD format.');
  }
  return date;
};

const numericOrder = (value: unknown) => {
  if (value === undefined || value === '') return undefined;
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(number) || Math.abs(number) > 1_000_000) {
    return fail('Order must be a whole number.');
  }
  return number;
};

const validateSettings = (slug: string, value: unknown) => {
  const data = record(value, 'Website settings');
  const allowed = new Set([
    'group_name',
    'pi',
    'tagline',
    'primary_color',
    'logo',
    'theme',
    'banner',
    'show_home_banner',
    'hero_images',
    'show_alumni',
    'people_sections',
    'publication_order',
    'contact_email',
    'address',
    'links',
    'navigation',
    'page_names',
  ]);
  if (Object.keys(data).some((key) => !allowed.has(key))) {
    return fail('Website settings include an unsupported field.');
  }

  const result: Record<string, unknown> = {
    ...optionalStringFields(data, ['group_name', 'pi', 'tagline', 'address'], 5000),
  };
  if (data.theme !== undefined) {
    if (typeof data.theme !== 'string' || !themes.has(data.theme)) return fail('Choose an approved website template.');
    result.theme = data.theme;
  }
  if (data.primary_color !== undefined && data.primary_color !== '') {
    if (typeof data.primary_color !== 'string' || !/^#[0-9a-f]{6}$/i.test(data.primary_color)) {
      return fail('Primary color must be a six-digit hex color, such as #47156a.');
    }
    result.primary_color = data.primary_color.toLowerCase();
  }
  for (const field of ['logo', 'banner']) {
    const image = validateImagePath(slug, data[field], field);
    if (image) result[field] = image;
  }
  if (data.hero_images !== undefined) {
    if (!Array.isArray(data.hero_images) || data.hero_images.length > 3) {
      return fail('Add no more than three homepage photos.');
    }
    result.hero_images = data.hero_images
      .map((item, index) => {
        const entry = record(item, `Homepage photo ${index + 1}`);
        const image = validateImagePath(slug, entry.image, `Homepage photo ${index + 1}`);
        if (!image) return fail(`Homepage photo ${index + 1} needs an image.`);
        return { image };
      });
  }
  if (data.show_alumni !== undefined) {
    if (typeof data.show_alumni !== 'boolean') return fail('Show Alumni must be on or off.');
    result.show_alumni = data.show_alumni;
  }
  if (data.show_home_banner !== undefined) {
    if (typeof data.show_home_banner !== 'boolean') return fail('Show homepage banner must be on or off.');
    result.show_home_banner = data.show_home_banner;
  }
  if (data.publication_order !== undefined) {
    if (!Array.isArray(data.publication_order)
      || data.publication_order.some((id) => typeof id !== 'string' || !isValidSlug(id))
      || new Set(data.publication_order).size !== data.publication_order.length) {
      return fail('Publication order must contain unique publication IDs.');
    }
    result.publication_order = data.publication_order;
  }
  if (data.people_sections !== undefined) {
    const sections = record(data.people_sections, 'People sections');
    if (Object.keys(sections).some((key) => !['enabled', 'groups'].includes(key))) {
      return fail('People sections include an unsupported field.');
    }
    const validated: Record<string, unknown> = {};
    if (sections.enabled !== undefined) {
      if (typeof sections.enabled !== 'boolean') return fail('People sections must be on or off.');
      validated.enabled = sections.enabled;
    }
    if (sections.groups !== undefined) {
      if (!Array.isArray(sections.groups) || sections.groups.length > peopleSectionIds.size) {
        return fail('People sections must be a list of supported groups.');
      }
      const seen = new Set<string>();
      validated.groups = sections.groups.map((item, index) => {
        const group = record(item, `People section ${index + 1}`);
        if (Object.keys(group).some((key) => !['id', 'name', 'visible'].includes(key))) {
          return fail('People section includes an unsupported field.');
        }
        if (typeof group.id !== 'string' || !peopleSectionIds.has(group.id) || seen.has(group.id)) {
          return fail('People section IDs must be supported and unique.');
        }
        seen.add(group.id);
        const result: Record<string, unknown> = { id: group.id };
        if (group.name !== undefined) {
          result.name = text(group.name, 'People section name', { required: true, maximum: 200 });
        }
        if (group.visible !== undefined) {
          if (typeof group.visible !== 'boolean') return fail('People section visibility must be on or off.');
          result.visible = group.visible;
        }
        return result;
      });
    }
    result.people_sections = validated;
  }
  if (data.contact_email !== undefined && data.contact_email !== '') {
    const email = text(data.contact_email, 'Contact email', { maximum: 254 }) as string;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Enter a valid contact email address.');
    result.contact_email = email;
  }
  if (data.links !== undefined) {
    if (!Array.isArray(data.links) || data.links.length > 20) return fail('Add no more than 20 website links.');
    result.links = data.links.map((item, index) => {
      const link = record(item, `Link ${index + 1}`);
      return {
        label: text(link.label, `Link ${index + 1} label`, { required: true, maximum: 100 }),
        url: validateWebUrl(link.url, `Link ${index + 1} address`),
      };
    });
  }
  if (data.navigation !== undefined) {
    const navigation = record(data.navigation, 'Navigation settings');
    if (Object.keys(navigation).some((key) => !navigationKeys.has(key))) {
      return fail('Navigation settings include an unsupported page.');
    }
    if (Object.values(navigation).some((visible) => typeof visible !== 'boolean')) {
      return fail('Navigation options must be on or off.');
    }
    result.navigation = navigation;
  }
  if (data.page_names !== undefined) {
    const pageNames = record(data.page_names, 'Page names');
    if (Object.keys(pageNames).some((key) => !pageNameKeys.has(key))) {
      return fail('Page names include an unsupported page.');
    }
    result.page_names = Object.fromEntries(Object.entries(pageNames).map(([key, value]) => [
      key,
      text(value, `Page name for ${key}`, { required: true, maximum: 200 }),
    ]));
  }
  return result;
};

const validatePage = (value: unknown) => {
  const data = record(value, 'Page');
  const title = text(data.title, 'Page title', { maximum: 200 });
  const body = text(data.body, 'Page text', { maximum: 100_000 });
  return { data: { ...(title ? { title } : {}) }, body: body || '' };
};

const validateEntry = (slug: string, collection: string, value: unknown) => {
  const data = record(value, 'Content item');
  const body = text(data.body, 'Description', { maximum: collection === 'publications' ? Infinity : 100_000 }) || '';
  const result: Record<string, unknown> = {};

  if (collection === 'people') {
    result.name = text(data.name, 'Name', { required: true, maximum: 200 });
    Object.assign(result, optionalStringFields(data, ['role', 'email'], 500));
    if (result.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(result.email))) {
      return fail('Enter a valid email address.');
    }
    const photo = validateImagePath(slug, data.photo, 'Photo');
    if (photo) result.photo = photo;
    const order = numericOrder(data.order);
    if (order !== undefined) result.order = order;
    if (data.alumni !== undefined) {
      if (typeof data.alumni !== 'boolean') return fail('Alumni must be on or off.');
      result.alumni = data.alumni;
    }
    if (data.removed !== undefined) {
      if (typeof data.removed !== 'boolean') return fail('Removed must be on or off.');
      result.removed = data.removed;
    }
    if (data.section !== undefined) {
      if (typeof data.section !== 'string' || (data.section !== '' && !peopleSectionIds.has(data.section))) {
        return fail('Choose a supported people section.');
      }
      if (data.section) result.section = data.section;
    }
  } else if (collection === 'research') {
    result.title = text(data.title, 'Research topic title', { required: true, maximum: 200 });
    const image = validateImagePath(slug, data.image, 'Image');
    if (image) result.image = image;
    const order = numericOrder(data.order);
    if (order !== undefined) result.order = order;
  } else if (collection === 'publications') {
    result.authors = text(data.authors, 'Authors', { required: true, maximum: Infinity });
    result.title = text(data.title, 'Publication title', { required: true, maximum: Infinity });
    Object.assign(result, optionalStringFields(data, ['journal', 'volume', 'issue', 'pages', 'doi'], Infinity));
    result.year = typeof data.year === 'number'
      ? data.year
      : text(data.year, 'Year', { maximum: Infinity }) || '';
    if (data.url) result.url = validateWebUrl(data.url, 'URL', Infinity);
    const image = validateImagePath(slug, data.image, 'TOC image', Infinity);
    if (image) result.image = image;
    if (data.orcid_work !== undefined) {
      if (typeof data.orcid_work !== 'string'
        || !/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]\/[1-9]\d*$/.test(data.orcid_work)) {
        return fail('The ORCID publication identifier is invalid.');
      }
      result.orcid_work = data.orcid_work;
    }
  } else if (collection === 'news') {
    result.title = text(data.title, 'News title', { required: true, maximum: 300 });
    result.date = validDate(data.date);
    const image = validateImagePath(slug, data.image, 'Image');
    if (image) result.image = image;
  } else {
    return fail('Choose a supported content section.');
  }

  return { data: result, body };
};

export const prepareContentFile = (
  labSlug: string,
  collection: unknown,
  idValue: unknown,
  value: unknown,
) => {
  if (!isValidSlug(labSlug)) return fail('Choose a valid lab.');
  if (typeof collection !== 'string') return fail('Choose a supported content section.');

  if (collection === 'settings') {
    const settings = validateSettings(labSlug, value);
    return {
      path: `src/content/labs/${labSlug}/settings.yaml`,
      content: `${stringify(settings).trimEnd()}\n`,
      message: `Update ${labSlug} website settings`,
    };
  }

  const id = typeof idValue === 'string' ? idValue : '';
  if (collection === 'pages') {
    if (!pageIds.has(id)) return fail('Choose an existing lab page.');
    const page = validatePage(value);
    return {
      path: `src/content/labs/${labSlug}/pages/${id}.md`,
      content: stringifyMarkdown({ ...page.data, ...(id === 'home' ? { show_text: true } : {}) }, page.body),
      message: `Update ${labSlug} ${id} page`,
    };
  }

  if (!['people', 'research', 'publications', 'news'].includes(collection)) {
    return fail('Choose a supported content section.');
  }
  if (!isValidSlug(id)) return fail('Use a short, lowercase name with hyphens only.');
  const entry = validateEntry(labSlug, collection, value);
  return {
    path: `src/content/labs/${labSlug}/${collection}/${id}.md`,
    content: stringifyMarkdown(entry.data, entry.body),
    message: `Update ${labSlug} ${collection} item`,
  };
};

export const preparePeopleOrder = (
  labSlug: string,
  idsValue: unknown,
  people: Array<{ id: string; data: Record<string, unknown>; body: string }>,
) => {
  if (!isValidSlug(labSlug)) return fail('Choose a valid lab.');
  if (!Array.isArray(idsValue) || idsValue.some((id) => typeof id !== 'string' || !isValidSlug(id))) {
    return fail('Provide a list of valid person IDs.');
  }
  const currentPeople = people.filter((person) =>
    person.data.alumni !== true && person.data.removed !== true
  );
  const currentIds = new Set(currentPeople.map(({ id }) => id));
  if (new Set(idsValue).size !== idsValue.length
    || idsValue.length !== currentIds.size
    || idsValue.some((id) => !currentIds.has(id))) {
    return fail('The order must include every current member exactly once.');
  }
  const byId = new Map(currentPeople.map((person) => [person.id, person]));
  return {
    files: idsValue.map((id, order) => {
      const person = byId.get(id as string)!;
      return {
        path: `src/content/labs/${labSlug}/people/${person.id}.md`,
        content: stringifyMarkdown({ ...person.data, order }, person.body),
      };
    }),
    message: `Reorder ${labSlug} lab members`,
  };
};

export const prepareUpload = (labSlug: string, value: unknown) => {
  if (!isValidSlug(labSlug)) return fail('Choose a valid lab.');
  const data = record(value, 'Image upload');
  const fileName = text(data.name, 'Image file name', { required: true, maximum: 200 }) as string;
  const contentType = text(data.contentType, 'Image type', { required: true, maximum: 100 }) as string;
  const base64 = text(data.base64, 'Image content', { required: true, maximum: 8_000_000 }) as string;
  const allowedTypes: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
  };
  const extension = allowedTypes[contentType];
  if (!extension) return fail('Upload a JPG, PNG, WebP, or GIF image.');
  if (/[\\/\x00-\x1f\x7f]/.test(fileName)) {
    return fail('The image file name contains unsupported characters.');
  }
  if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 !== 0) {
    return fail('The image upload could not be read.');
  }
  const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) return fail('Images must be smaller than 5 MB.');
  const startsWith = (...signature: number[]) =>
    signature.every((byte, index) => bytes[index] === byte);
  const ascii = (start: number, end: number) =>
    String.fromCharCode(...bytes.subarray(start, end));
  const validSignature = contentType === 'image/jpeg'
    ? startsWith(0xff, 0xd8, 0xff)
    : contentType === 'image/png'
      ? startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
      : contentType === 'image/gif'
        ? ['GIF87a', 'GIF89a'].includes(ascii(0, 6))
        : startsWith(0x52, 0x49, 0x46, 0x46) && ascii(8, 12) === 'WEBP';
  if (!validSignature) return fail('The image data does not match its file type.');
  const suppliedExtension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : '';
  if (suppliedExtension && suppliedExtension !== extension
    && !(contentType === 'image/jpeg' && suppliedExtension === '.jpeg')) {
    return fail('The image file extension does not match its format.');
  }
  const baseName = fileName.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'image';
  const uniqueName = `${crypto.randomUUID().slice(0, 8)}-${baseName}${extension}`;
  return {
    path: `public/${labSlug}/uploads/${uniqueName}`,
    content: bytes,
    publicPath: `/${labSlug}/uploads/${uniqueName}`,
  };
};
