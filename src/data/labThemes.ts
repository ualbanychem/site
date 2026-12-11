export const labThemeIds = [
  'feldblyum',
  'mosaic',
  'celestial',
  'take2',
  'wendlandt',
  'wanglab',
  'chakraborty',
] as const;

export type LabTheme = (typeof labThemeIds)[number];

export const labThemeInfo: Record<
  LabTheme,
  { label: string; description: string; brandLogo: string; universityLogo: string }
> = {
  feldblyum: {
    label: 'Feldblyum Lab',
    description: 'A clean lab-site style with a purple gradient menu and gold accents.',
    brandLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
    universityLogo: '/branding/ualbany/formal-left-purple-black.png',
  },
  mosaic: {
    label: 'Photo Mosaic',
    description: 'An airy, image-led home page with UAlbany purple and gold accents.',
    brandLogo: '/branding/ualbany/formal-left-purple-black.png',
    universityLogo: '/branding/ualbany/formal-left-purple-black.png',
  },
  celestial: {
    label: 'Celestial',
    description: 'An atmospheric, space-inspired hero with understated UAlbany accents and text-link navigation.',
    brandLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
    universityLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
  },
  take2: {
    label: 'Take 2',
    description: 'A McGuire-inspired editorial layout with a left sidebar, hexagonal portraits, and linked publication records.',
    brandLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
    universityLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
  },
  wendlandt: {
    label: 'Workflow',
    description: 'An illustration-led chemistry site with focused research stories, a searchable publication gallery, and a lab-space mosaic.',
    brandLogo: '/branding/ualbany/formal-left-purple-black.png',
    universityLogo: '/branding/ualbany/formal-left-purple-black.png',
  },
  wanglab: {
    label: 'Wang Lab',
    description: 'A spacious editorial style with oversized typography, people-first profiles, and a research publication archive.',
    brandLogo: '/branding/ualbany/formal-left-purple-black.png',
    universityLogo: '/branding/ualbany/formal-left-purple-black.png',
  },
  chakraborty: {
    label: 'Chakraborty Group',
    description: 'A science-forward editorial style with an image-led hero, deep-color navigation, and a Current/Alumni members menu.',
    brandLogo: '/branding/ualbany/formal-left-purple-black.png',
    universityLogo: '/branding/ualbany/formal-left-purple-black.png',
  },
};
