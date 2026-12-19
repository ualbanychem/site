# University at Albany Department of Chemistry Web Hub

This is a static Astro 7 site for the department and for managed faculty lab sites. It uses plain Astro components, one global CSS file, and build-time content collections. The public site is deployed as an assets-only Cloudflare Worker. A separate Cloudflare Worker provides one-time-code sign-in and editor administration.

## Local commands

```sh
npm install
npm run dev
npm run build
npm run preview
npm run deploy
npm run auth:dev
npm run auth:deploy
```

`npm run preview` builds the site and starts Wrangler locally. `npm run deploy` builds and deploys the static `dist/` directory; it does not run automatically for ordinary local work.
`npm run auth:dev` starts the editor authentication API locally. The auth Worker cannot send sign-in email or access the production GitHub App until its Cloudflare bindings and secrets are configured.
Run `node --test auth-worker/test/content-routes.test.mjs` to check the editor save route and lab authorization without production credentials.

## Folder map

- `src/pages/` - Department and dynamic managed-lab routes.
- `src/layouts/` - Shared lab layout.
- `src/styles/global.css` - Single global stylesheet.
- `src/content.config.ts` - Astro 7 content collections.
- `src/data/faculty.yaml` - Department faculty index.
- `src/content/labs/` - Lab settings and Markdown content.
- `public/<slug>/admin/` - Authenticated editor page for a lab.
- `public/editor-admin/` - Admin-only account and redirect management page.
- `public/editor/` - Shared editor interface assets.
- `auth-worker/` - Editor authentication API, D1 schema, and GitHub App integration.
- `scripts/generate-redirects.mjs` - Generates Cloudflare Workers static-asset redirect rules at build time.
- `public/<slug>/uploads/` - Lab media files.
- `wrangler.jsonc` - Static assets-only Worker configuration.

## Add a managed lab

Administrators can add a new managed lab in `/editor-admin/` using **Add a faculty website**, then assign editors after the new site is created. The new starter site becomes public after the site rebuilds.

Alternatively, to add one manually:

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

Administrators can add a redirect using **Add a faculty website** in `/editor-admin/`. Independent faculty entries currently require the manual procedure below.

Add an entry to `src/data/faculty.yaml` and provide `url`:

```yaml
- name: Faculty Name
  slug: profile-key
  area: Research area
  type: redirect
  url: https://example.edu/profile/
```

Use `type: independent` for a faculty member with an independent profile that is not a managed lab. `type: redirect` entries send `/<slug>/` to the external URL using a temporary HTTP 302 redirect. The redirect list is generated into `dist/_redirects` on every site build. `type: independent` entries remain direct external links on the department landing page.

Administrators can update redirect destinations at `/editor-admin/`. Saving a redirect changes `src/data/faculty.yaml` through the authenticated editor service; the public redirect updates after the normal site build and deployment.
Administrators can also switch a redirect entry to a managed site from that page. After confirmation, the starter files and faculty entry are committed together; the redirect stops when the site rebuilds. Assign editors after creating the managed site. The switch is rejected if the lab already has files, to avoid overwriting them.

Administrators can remove any faculty entry under **Remove a faculty listing** in `/editor-admin/`. Removing a redirect also stops that redirect after the rebuild; independent external websites are unchanged. Removing a managed listing does not delete or unpublish its website, content, or images: they remain publicly accessible. Managed editor access is unavailable while the listing is absent, but editor assignments are retained and can become active if the lab is restored. Remove editor assignments separately under **People with access** if access should not return.

## Editor access and deployment setup

Faculty sign in with a one-time email code. Administrators add editor email addresses and assign one or more faculty slugs at `/editor-admin/`. Editors do not need GitHub accounts. A GitHub App is used only by the server to save authorized content changes to this repository.

The lab editor is designed for novice users: it opens on basic website settings, with a separate editing tab for each visible page. The Pages table changes page names and visibility; unchecking a page hides its editing tab until it is checked again. After saving and rebuilding, hidden pages (including individual news articles when News is hidden) have no public page at their usual addresses. This is not a privacy feature: content remains in the public repository, and uploaded files may remain accessible.

The Home tab contains the homepage banner; the Contact tab contains contact information and additional links. Each tab saves its page text and settings separately.

The Publications tab lists publications from newest to oldest with editor-only numbers, the first author's last name, year, and journal. Drag papers or use the arrow buttons to reorder them within a year, then choose **Save order** once; the public site follows that order after rebuilding. New papers without a saved position appear after ordered papers in their year. Use the pencil to edit an entry or the trashcan to permanently remove it after confirmation. The number is its position in this list, not a saved publication identifier. After a deletion is confirmed, the list updates without reloading; refresh the editor to see changes made elsewhere. If the repository changes before an order is saved, refresh and reorder again to avoid overwriting another edit.

To import public ORCID works, open **Import from ORCID**, enter an ORCID iD or profile URL, select the works to import (or choose **Select all available**), and confirm. Keep the editor open while it checks existing entries and processes imports in batches; each import batch is committed separately and triggers a website rebuild. The duplicate check handles up to 2,000 total publications, using titles, DOIs, and ORCID identifiers. If the repository changes during the check or an import stops, search again and retry; already imported entries are skipped. Only public ORCID records are available; missing authors and unusable URLs are reported so the editor can correct them afterward. ORCID's anonymous public API is subject to its usage limits.

Publication details include free-text year, volume, issue, page numbers, and DOI, plus a URL and an optional uploaded TOC image. The URL appears as a separate Link; use an http or https address or a safe site-relative path. The TOC image appears beside the citation, or below it on smaller screens. Existing numeric years remain supported.

The People section manages current members, alumni, and the alumni display setting. Click the pencil next to a person to edit them, or **Add a person** to create a new entry. Current members can be reordered by dragging or using the arrow buttons; save the order once after making the desired changes. The optional Separate sections setting displays people in their assigned sections and allows editors to rename and enable sections. Unassigned people and people assigned to an off section appear under Other members; ordering applies within each section. Removed people can be restored using Advanced settings; permanent deletion removes the person and deletes their uploaded photo only when it can be checked safely and is not referenced elsewhere. Advanced settings also reveal the accent color, additional links, and other less common controls. Switching the Advanced toggle preserves unsaved edits; the editor warns before discarding them when navigating or signing out. Editors can upload JPG, PNG, WebP, or GIF images up to 5 MB; uploaded filenames are normalized to safe website paths. Saving content commits it directly to the repository and starts the normal website build; editors are asked to confirm before each save. A floating message shows saving progress and results even when scrolled down. Image uploads are committed immediately, so the editor explains that the image is not shown on a page until that page is saved.

The editor API is a separate Worker configured in `auth-worker/wrangler.jsonc` for `editor-api.ualbanychem.org`. The existing Decap authentication Worker remains at `auth.ualbanychem.org`. Before deploying the new editor Worker, an administrator must:

1. Create a Cloudflare D1 database named `ualbanychem-editor-auth-us` with the **US jurisdiction** selected, then set its ID in `auth-worker/wrangler.jsonc` and apply `auth-worker/migrations/0001_init.sql`. The original empty APAC database is not used.
2. Onboard `ualbanychem.org` as a sender domain in Cloudflare Email Service. On Workers Free, add and verify the first administrator’s address and each editor’s address under **Email Service > Email Routing > Destination Addresses** before granting access; verification is needed once per address. Sending to arbitrary recipients without this verification requires Workers Paid. Review proposed DNS records before accepting them. Email Sending uses the `cf-bounce` subdomain; preserve the existing root MX and DMARC records. See Cloudflare’s [destination address](https://developers.cloudflare.com/email-service/configuration/destination-addresses/), [domain configuration](https://developers.cloudflare.com/email-service/configuration/domains/), and [pricing](https://developers.cloudflare.com/email-service/platform/pricing/) guides.
3. Create and install a GitHub App on `ualbanychem/site` with repository Contents read/write permission. Faculty do not use this app or need GitHub accounts.
4. Configure the GitHub App ID, installation ID, private key, `OTP_PEPPER`, and the first administrator’s email as auth Worker secrets. Never put secret values in this public repository. Cloudflare documents that `wrangler secret put` immediately deploys a new Worker version, so coordinate secret setup with the initial deployment rather than treating it as a purely local preparation step.
5. With approval, deploy the auth Worker and test one-time sign-in, editor access, admin permissions, and a redirect before inviting faculty.

The first administrator is provisioned when `BOOTSTRAP_ADMIN_EMAIL` is set as a Worker secret and that email requests a sign-in code. Remove that secret after the administrator has signed in. To change the first admin later, another active administrator can grant admin access in the management page.

The 30-day option creates a revocable server-side session that expires no later than 30 days after sign-in. Without the option, the session expires after 12 hours and uses a browser-session cookie.

## Test the editor locally

Run the auth Worker and Astro dev server in separate terminals:

```sh
npm run auth:dev
npm run dev
```

Open `/feldblyum/admin/` for the lab editor or `/editor-admin/` for administration. If the Astro dev server does not resolve the directory URL, use `/feldblyum/admin/index.html`. Local sign-in requires a local D1 database and test email binding; the production email and GitHub App credentials must not be copied into local files.

Live at https://ualbanychem.org