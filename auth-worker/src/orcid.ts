import bibtex from '@orcid/bibtex-parse-js';

type Data = Record<string, unknown>;

const object = (value: unknown): Data =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Data : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const valueText = (value: unknown) => {
  const text = object(value).value;
  return typeof text === 'string' ? text.trim() : '';
};

export class OrcidError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const normalizeOrcid = (value: unknown) => {
  if (typeof value !== 'string') throw new OrcidError(400, 'Enter an ORCID iD.');
  const id = value.trim().replace(/^https?:\/\/orcid\.org\//i, '').replace(/\/$/, '').toUpperCase();
  if (!/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(id)) {
    throw new OrcidError(400, 'Enter an ORCID iD such as 0000-0002-1825-0097.');
  }
  const digits = id.replaceAll('-', '');
  let total = 0;
  for (const digit of digits.slice(0, 15)) total = (total + Number(digit)) * 2;
  const check = (12 - total % 11) % 11;
  if (digits[15] !== (check === 10 ? 'X' : String(check))) {
    throw new OrcidError(400, 'That ORCID iD has an incorrect check digit.');
  }
  return id;
};

export const normalizeDoi = (value: unknown) => typeof value === 'string'
  ? value.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '').trim().toLowerCase()
  : '';

export const normalizeTitle = (value: unknown) => typeof value === 'string'
  ? value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  : '';

const doiFrom = (source: unknown) => {
  const ids = list(object(source)['external-id']);
  const doi = ids.map(object).find((item) =>
    String(item['external-id-type']).toLowerCase() === 'doi'
      && (!item['external-id-relationship'] || item['external-id-relationship'] === 'self'));
  return normalizeDoi(doi?.['external-id-value']);
};

const getJson = async (id: string, suffix: string): Promise<Data> => {
  let response: Response;
  try {
    response = await fetch(`https://pub.orcid.org/v3.0/${id}/${suffix}`, {
      headers: { Accept: 'application/json' },
    });
  } catch (error) {
    console.error('ORCID request failed:', error instanceof Error ? error.message : 'Unknown network error');
    throw new OrcidError(502, 'ORCID could not be reached. Please try again.');
  }
  if (response.status === 404) throw new OrcidError(404, 'The ORCID record or publication was not found or is not public.');
  if (!response.ok) throw new OrcidError(502, `ORCID could not provide the publications (status ${response.status}). Please try again.`);
  try {
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid response');
    return object(data);
  } catch (error) {
    console.error('ORCID returned an invalid response:', error instanceof Error ? error.message : 'Unknown response error');
    throw new OrcidError(502, 'ORCID returned an unreadable response. Please try again.');
  }
};

export interface OrcidPreview {
  id: string;
  title: string;
  year: string;
  journal: string;
  doi: string;
  type: string;
}

export const listOrcidWorks = async (id: string): Promise<OrcidPreview[]> => {
  const data = await getJson(id, 'works');
  if (!Array.isArray(data.group)) throw new OrcidError(502, 'ORCID returned an unreadable publication list.');
  return data.group.map(object).map((group) => {
    const summaries = list(group['work-summary']).map(object).sort((a, b) =>
      Number(a['display-index'] || 9999) - Number(b['display-index'] || 9999));
    const work = summaries[0] || {};
    const putCode = work['put-code'];
    if (!Number.isSafeInteger(putCode) || Number(putCode) <= 0) {
      throw new OrcidError(502, 'ORCID returned a publication without a usable identifier.');
    }
    return {
      id: String(putCode),
      title: valueText(object(work.title).title),
      year: valueText(object(work['publication-date']).year),
      journal: valueText(work['journal-title']),
      doi: doiFrom(work['external-ids']) || doiFrom(group['external-ids']),
      type: typeof work.type === 'string' ? work.type : '',
    };
  });
};

export const readOrcidWork = async (id: string, putCode: string) => {
  const work = await getJson(id, `work/${putCode}`);
  const citation = object(work.citation);
  let tags: Record<string, string> = {};
  if (citation['citation-type'] === 'bibtex' && typeof citation['citation-value'] === 'string') {
    try {
      const entries = bibtex.toJSON(citation['citation-value']);
      tags = Object.fromEntries(Object.entries(entries[0]?.entryTags || {}).map(([key, value]) => [key.toLowerCase(), value]));
    } catch (error) {
      console.error('ORCID citation could not be read:', error instanceof Error ? error.message : 'Unknown citation error');
    }
  }
  const contributors = list(object(work.contributors).contributor).map(object)
    .filter((person) => {
      const role = object(person['contributor-attributes'])['contributor-role'];
      return !role || role === 'author' || role === 'co-author';
    })
    .map((person) => valueText(person['credit-name'])).filter(Boolean);
  const authors = contributors.join(', ') || tags.author || '';
  const title = valueText(object(work.title).title) || tags.title || '';
  const url = valueText(work.url) || tags.url || '';
  let safeUrl = '';
  if (url) {
    try {
      const parsed = new URL(url);
      if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) safeUrl = url;
    } catch {
      console.error('ORCID provided an invalid publication URL.');
    }
  }
  return {
    title,
    authors: authors || 'Authors not provided by ORCID',
    missingAuthors: !authors,
    year: valueText(object(work['publication-date']).year) || tags.year || '',
    journal: valueText(work['journal-title']) || tags.journal || tags.booktitle || '',
    volume: tags.volume || '',
    issue: tags.number || '',
    pages: tags.pages || '',
    doi: doiFrom(work['external-ids']) || normalizeDoi(tags.doi),
    url: safeUrl,
    omittedUrl: !!url && !safeUrl,
  };
};
