export const peopleSectionDefaults = [
  { id: 'professor', name: 'The Professor' },
  { id: 'postdoctoral', name: 'Postdoctoral Scholars' },
  { id: 'phd', name: 'Ph.D. Students' },
  { id: 'ms', name: 'M.S. Students' },
  { id: 'graduate', name: 'Graduate Students' },
  { id: 'bs', name: 'B.S. Students' },
  { id: 'technician', name: 'Technician' },
] as const;

export const peopleSectionIds = [
  'professor', 'postdoctoral', 'phd', 'ms', 'graduate', 'bs', 'technician',
] as const;

export type PeopleSectionId = (typeof peopleSectionIds)[number];
export type PeopleSections = {
  enabled?: boolean;
  groups?: Array<{ id: PeopleSectionId; name?: string; visible?: boolean }>;
};

export function groupCurrentPeople<T extends { entry: { data: { section?: PeopleSectionId | '' } } }>(
  people: T[],
  settings?: PeopleSections,
): Array<{ name: string | null; people: T[] }> {
  if (!settings?.enabled) return [{ name: null, people }];

  const configured = settings.groups ?? [];
  const groups: NonNullable<PeopleSections['groups']> = [
    ...configured,
    ...peopleSectionDefaults.filter((group) => !configured.some(({ id }) => id === group.id)),
  ];
  const visibleIds = new Set(groups.filter((group) => group.visible !== false).map(({ id }) => id));
  const result = groups.filter((group) => group.visible !== false).map((group) => ({
    name: group.name ?? peopleSectionDefaults.find(({ id }) => id === group.id)!.name,
    people: people.filter(({ entry }) => entry.data.section === group.id),
  })).filter((group) => group.people.length > 0);
  const other = people.filter(({ entry }) => !entry.data.section || !visibleIds.has(entry.data.section));
  if (other.length) result.push({ name: 'Other members', people: other });
  return result;
}
