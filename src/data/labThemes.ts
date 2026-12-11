export const labThemeIds = [
  'feldblyum',
  'mosaic',
  'celestial',
  'nanocluster',
  'chakraborty',
  'freedman',
  'mcguire',
  'take2',
  'solomon',
  'wangxiao',
  'wendlandt',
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
  nanocluster: {
    label: 'Lab Portrait',
    description: 'A quiet, image-led layout with a generous group portrait and concise research highlights.',
    brandLogo: '/branding/ualbany/formal-left-purple-black.png',
    universityLogo: '/branding/ualbany/formal-left-purple-black.png',
  },
  chakraborty: {
    label: 'Members & Milestones',
    description: 'A welcoming academic layout with an accessible Members menu for current researchers and alumni.',
    brandLogo: '/branding/ualbany/formal-left-purple-black.png',
    universityLogo: '/branding/ualbany/formal-left-purple-black.png',
  },
  freedman: {
    label: 'Quantum Materials',
    description: 'A dramatic dark canvas for a lab combining synthesis, measurement, and emerging materials.',
    brandLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
    universityLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
  },
  mcguire: {
    label: 'Cosmic Chemistry',
    description: 'An observatory-inspired style for molecular discoveries, research updates, and scientific tools.',
    brandLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
    universityLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
  },
  take2: {
    label: 'Take 2',
    description: 'A McGuire-inspired editorial layout with a left sidebar, hexagonal portraits, and linked publication records.',
    brandLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
    universityLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
  },
  solomon: {
    label: 'Climate & Atmosphere',
    description: 'An editorial, image-friendly layout for environmental chemistry, climate, and featured publications.',
    brandLogo: '/branding/ualbany/formal-left-purple-black.png',
    universityLogo: '/branding/ualbany/formal-left-purple-black.png',
  },
  wangxiao: {
    label: 'Research Network',
    description: 'A bright, collaborative layout with space for lab imagery and institutional partnerships.',
    brandLogo: '/branding/ualbany/formal-left-purple-black.png',
    universityLogo: '/branding/ualbany/formal-left-purple-black.png',
  },
  wendlandt: {
    label: 'Research Workflow',
    description: 'A modern, minimal design that makes a lab’s research process the centerpiece.',
    brandLogo: '/branding/ualbany/formal-left-purple-black.png',
    universityLogo: '/branding/ualbany/informal-left-gold-white-transparent.png',
  },
};
