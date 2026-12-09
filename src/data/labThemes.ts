export const labThemeIds = [
  'feldblyum',
  'mosaic',
  'celestial',
] as const;

export type LabTheme = (typeof labThemeIds)[number];

export const labThemeInfo: Record<
  LabTheme,
  { label: string; description: string; universityLogo: string }
> = {
  feldblyum: {
    label: 'Feldblyum Lab',
    description: 'A clean lab-site style with a purple gradient menu and gold accents.',
    universityLogo: '/branding/ualbany/formal-left-purple-black.png',
  },
  mosaic: {
    label: 'Photo Mosaic',
    description: 'An airy, image-led home page with UAlbany purple and gold accents.',
    universityLogo: '/branding/ualbany/formal-left-purple-black.png',
  },
  celestial: {
    label: 'Celestial',
    description: 'An atmospheric, space-inspired hero with understated UAlbany accents and text-link navigation.',
    universityLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
  },
};
