import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { parse } from 'yaml';

const source = await readFile(new URL('../src/data/faculty.yaml', import.meta.url), 'utf8');
const faculty = parse(source);
if (!Array.isArray(faculty)) {
  throw new Error('src/data/faculty.yaml must contain a list of faculty records.');
}

const redirects = faculty
  .filter((person) => person?.type === 'redirect')
  .flatMap((person) => {
    if (typeof person.slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(person.slug)) {
      throw new Error('Redirect entries must have a valid lowercase slug.');
    }
    if (typeof person.url !== 'string') {
      throw new Error(`Redirect entry "${person.slug}" is missing its destination URL.`);
    }
    const destination = new URL(person.url);
    if (!['http:', 'https:'].includes(destination.protocol)) {
      throw new Error(`Redirect entry "${person.slug}" must use an http or https URL.`);
    }
    if (['ualbanychem.org', 'www.ualbanychem.org'].includes(destination.hostname)) {
      throw new Error(`Redirect entry "${person.slug}" cannot point back to this site.`);
    }
    return [`/${person.slug} ${destination.href} 302`, `/${person.slug}/ ${destination.href} 302`];
  });

await mkdir(new URL('../dist/', import.meta.url), { recursive: true });
await writeFile(new URL('../dist/_redirects', import.meta.url), `${redirects.join('\n')}\n`, 'utf8');
console.log(`Wrote ${redirects.length / 2} faculty redirect rule(s) to dist/_redirects.`);
