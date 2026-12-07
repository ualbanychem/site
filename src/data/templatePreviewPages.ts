export const templatePreviewPageIds = [
  'research',
  'people',
  'publications',
  'news',
  'join',
  'contact',
] as const;

export type TemplatePreviewPage = 'home' | (typeof templatePreviewPageIds)[number];

export const templatePreviewPageLabels: Record<TemplatePreviewPage, string> = {
  home: 'Home',
  research: 'Research',
  people: 'People',
  publications: 'Publications',
  news: 'News',
  join: 'Join',
  contact: 'Contact',
};
