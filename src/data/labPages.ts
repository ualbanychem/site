export const labPageIds = [
  'home', 'research', 'people', 'publications', 'instrumentation',
  'teaching', 'join', 'news', 'contact',
] as const;

export type LabPageId = (typeof labPageIds)[number];

export interface LabPageSettings {
  navigation?: Partial<Record<LabPageId, boolean>>;
  page_names?: Partial<Record<LabPageId, string>>;
}

export const isPageVisible = (settings: LabPageSettings, page: LabPageId) =>
  settings.navigation?.[page] !== false;

export const pageName = (settings: LabPageSettings, page: LabPageId, fallback: string) =>
  settings.page_names?.[page]?.trim() || fallback;
