export const templatePreviewPageIds = [
  'research',
  'facilities',
  'instrumentation',
  'people',
  'publications',
  'teaching',
  'news',
  'join',
  'contact',
] as const;

export type TemplatePreviewPage = 'home' | (typeof templatePreviewPageIds)[number];

export const templatePreviewPageLabels: Record<TemplatePreviewPage, string> = {
  home: 'Home',
  research: 'Research',
  facilities: 'Facilities',
  instrumentation: 'Instrumentation',
  people: 'People',
  publications: 'Publications',
  teaching: 'Teaching',
  news: 'News',
  join: 'Join',
  contact: 'Contact',
};
