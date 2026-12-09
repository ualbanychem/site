export const labThemeIds = [
  'simple',
  'editorial',
  'modern',
  'bold',
  'classic',
  'feldblyum',
  'mosaic',
  'celestial',
] as const;

export type LabTheme = (typeof labThemeIds)[number];

export const labThemeInfo: Record<
  LabTheme,
  { label: string; description: string; universityLogo: string }
> = {
  simple: {
    label: 'Simple',
    description: 'Clean, compact layout with a straightforward purple masthead.',
    universityLogo: '/branding/ualbany/formal-left-purple-black.png',
  },
  editorial: {
    label: 'Editorial',
    description: 'Serif typography and a narrow reading column in UAlbany purple and gold.',
    universityLogo: '/branding/ualbany/informal-left-gold-white.jpg',
  },
  modern: {
    label: 'Modern Grid',
    description: 'Soft backgrounds, pill navigation, and card-based sections.',
    universityLogo: '/branding/ualbany/informal-stacked-purple-black.png',
  },
  bold: {
    label: 'Bold UAlbany',
    description: 'High-contrast purple and gold with a prominent hero area.',
    universityLogo: '/branding/ualbany/informal-left-gold-white.jpg',
  },
  classic: {
    label: 'Classic Academic',
    description: 'Centered masthead, traditional type, and formal dividers.',
    universityLogo: '/branding/ualbany/formal-stacked-gold-white.jpg',
  },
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
    universityLogo: '/branding/ualbany/informal-left-gold-white.jpg',
  },
};
