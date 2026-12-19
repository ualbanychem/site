import { defineCollection } from 'astro:content';
import { file, glob } from 'astro/loaders';
import { z } from 'astro/zod';
import { labThemeIds } from './data/labThemes';
import { peopleSectionIds } from './data/peopleSections';

const generatedId = ({ entry }: { entry: string }) =>
  entry.replace(/\.(md|yaml)$/, '');

const excludeTemplate = '!**/_*/**';

const faculty = defineCollection({
  loader: file('src/data/faculty.yaml'),
  schema: z.object({
    name: z.string(),
    slug: z.string(),
    area: z.string().optional(),
    type: z.enum(['managed', 'redirect', 'independent']),
    url: z.string().optional(),
  }).superRefine((entry, context) => {
    if (entry.type === 'redirect' && !entry.url) {
      context.addIssue({
        code: 'custom',
        path: ['url'],
        message: 'Redirect entries require a destination URL.',
      });
    }
    if (entry.type === 'redirect' && entry.url) {
      try {
        const url = new URL(entry.url);
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported protocol');
        if (['ualbanychem.org', 'www.ualbanychem.org'].includes(url.hostname)) {
          throw new Error('A redirect cannot point back to this site');
        }
      } catch {
        context.addIssue({
          code: 'custom',
          path: ['url'],
          message: 'Redirect destination must be an external http or https URL.',
        });
      }
    }
  }),
});

const labSettings = defineCollection({
  loader: glob({
    base: './src/content/labs',
    pattern: ['**/settings.yaml', excludeTemplate],
    generateId: generatedId,
  }),
  schema: z.object({
    group_name: z.string().optional(),
    pi: z.string().optional(),
    tagline: z.string().optional(),
    primary_color: z.string().optional(),
    logo: z.string().optional(),
    theme: z.enum(labThemeIds).optional(),
    banner: z.string().optional(),
    hero_images: z.array(z.object({
      image: z.string(),
    })).max(3).optional(),
    show_alumni: z.boolean().optional(),
    show_home_banner: z.boolean().optional(),
    publication_order: z.array(z.string()).optional(),
    people_sections: z.object({
      enabled: z.boolean().optional(),
      groups: z.array(z.object({
        id: z.enum(peopleSectionIds),
        name: z.string().trim().min(1).max(200).optional(),
        visible: z.boolean().optional(),
      }).strict()).max(peopleSectionIds.length).refine(
        (groups) => new Set(groups.map((group) => group.id)).size === groups.length,
        'People section IDs must be unique.',
      ).optional(),
    }).strict().optional(),
    contact_email: z.string().optional(),
    address: z.string().optional(),
    links: z.array(z.object({
      label: z.string(),
      url: z.string(),
    })).optional(),
    navigation: z.object({
      home: z.boolean().optional(),
      research: z.boolean().optional(),
      facilities: z.boolean().optional(),
      instrumentation: z.boolean().optional(),
      people: z.boolean().optional(),
      publications: z.boolean().optional(),
      teaching: z.boolean().optional(),
      news: z.boolean().optional(),
      join: z.boolean().optional(),
      contact: z.boolean().optional(),
    }).optional(),
    page_names: z.object({
      home: z.string().optional(),
      research: z.string().optional(),
      instrumentation: z.string().optional(),
      people: z.string().optional(),
      publications: z.string().optional(),
      teaching: z.string().optional(),
      news: z.string().optional(),
      join: z.string().optional(),
      contact: z.string().optional(),
    }).optional(),
  }),
});

const labPages = defineCollection({
  loader: glob({
    base: './src/content/labs',
    pattern: ['**/pages/*.md', excludeTemplate],
    generateId: generatedId,
  }),
  schema: z.object({
    title: z.string().optional(),
    show_text: z.boolean().optional(),
  }),
});

const people = defineCollection({
  loader: glob({
    base: './src/content/labs',
    pattern: ['**/people/*.md', excludeTemplate],
    generateId: generatedId,
  }),
  schema: z.object({
    name: z.string(),
    role: z.string().optional(),
    photo: z.string().optional(),
    email: z.string().optional(),
    order: z.number().optional(),
    alumni: z.boolean().optional(),
    removed: z.boolean().optional(),
    section: z.union([z.enum(peopleSectionIds), z.literal('')]).optional(),
  }),
});

const research = defineCollection({
  loader: glob({
    base: './src/content/labs',
    pattern: ['**/research/*.md', excludeTemplate],
    generateId: generatedId,
  }),
  schema: z.object({
    title: z.string(),
    image: z.string().optional(),
    order: z.number().optional(),
  }),
});

const publications = defineCollection({
  loader: glob({
    base: './src/content/labs',
    pattern: ['**/publications/*.md', excludeTemplate],
    generateId: generatedId,
  }),
  schema: z.object({
    authors: z.string(),
    title: z.string(),
    journal: z.string().optional(),
    year: z.union([z.number(), z.string()]).transform(String),
    volume: z.string().optional(),
    issue: z.string().optional(),
    pages: z.string().optional(),
    doi: z.string().optional(),
    url: z.string().optional(),
    image: z.string().optional(),
    orcid_work: z.string().optional(),
  }),
});

const news = defineCollection({
  loader: glob({
    base: './src/content/labs',
    pattern: ['**/news/*.md', excludeTemplate],
    generateId: generatedId,
  }),
  schema: z.object({
    title: z.string(),
    date: z.coerce.date(),
    image: z.string().optional(),
  }),
});

export const collections = {
  faculty,
  labSettings,
  labPages,
  people,
  research,
  publications,
  news,
};
