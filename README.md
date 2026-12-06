# University at Albany Department of Chemistry Web Hub

This is a static Astro 7 site for the department and for managed faculty lab sites. It uses plain Astro components, one global CSS file, and build-time content collections. The production site is deployed as an assets-only Cloudflare Worker.

## Local commands

```sh
npm install
npm run dev
npm run build
npm run preview
npm run deploy
```

`npm run preview` builds the site and starts Wrangler locally. `npm run deploy` builds and deploys the static `dist/` directory; it does not run automatically for ordinary local work.

## Folder map

- `src/pages/` - Department and dynamic managed-lab routes.
- `src/layouts/` - Shared lab layout.
- `src/styles/global.css` - Single global stylesheet.
- `src/content.config.ts` - Astro 7 content collections.
- `src/data/faculty.yaml` - Department faculty index.
- `src/content/labs/` - Lab settings and Markdown content.
- `public/<slug>/admin/` - Decap CMS editor for a lab.
- `public/<slug>/uploads/` - Lab media files.
- `wrangler.jsonc` - Static assets-only Worker configuration.

## Add a managed lab

1. Copy `src/content/labs/_template/` to `src/content/labs/<slug>/`.
2. Copy `public/_template/` to `public/<slug>/`.
3. Replace every `_template` value in the copied files and folders with the new lab slug.
4. Replace placeholder settings and content in `src/content/labs/<slug>/`.
5. Add a faculty entry to `src/data/faculty.yaml`:

```yaml
- name: Faculty Name
  slug: <slug>
  area: Research area
  type: managed
```

The lab routes are generated automatically when `src/content/labs/<slug>/settings.yaml` exists.

## Add a redirect or independent faculty member

Add an entry to `src/data/faculty.yaml` and provide `url`:

```yaml
- name: Faculty Name
  slug: profile-key
  area: Research area
  type: redirect
  url: https://example.edu/profile/
```

Use `type: independent` for a faculty member with an independent profile that is not a managed lab. Redirect and independent entries are marked as external links on the department landing page.

## Test the editor locally

From the project root, run:

```sh
npx decap-server
npm run dev
```

Open `/feldblyum/admin/` during local development. `local_backend: true` in each editor configuration allows local Git-free editing when `npx decap-server` is running.

Live at https://ualbanychem.org