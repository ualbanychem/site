## Development

When starting the dev server, use background mode:

```
astro dev --background
```

Manage the background server with `astro dev stop`, `astro dev status`, and `astro dev logs`.

## Documentation

Full documentation: https://docs.astro.build

Consult these guides before working on related tasks:

- [Adding pages, dynamic routes, or middleware](https://docs.astro.build/en/guides/routing/)
- [Working with Astro components](https://docs.astro.build/en/basics/astro-components/)
- [Using React, Vue, Svelte, or other framework components](https://docs.astro.build/en/guides/framework-components/)
- [Adding or managing content](https://docs.astro.build/en/guides/content-collections/)
- [Adding styles or using Tailwind](https://docs.astro.build/en/guides/styling/)
- [Supporting multiple languages](https://docs.astro.build/en/guides/internationalization/)

## UAlbany Chemistry hub — project brief

### Architecture (decided — do not change without asking)
- ONE shared public GitHub repo, `ualbanychem/site`, in the free GitHub org "ualbanychem". It holds code and content for all "managed" labs.
- Astro 7.x static site (Node >= 22.23.4; local Node is v26). Deployed as ONE Cloudflare Worker with static assets only (no `main` script), to be attached to ualbanychem.org and www. We use Workers, NOT Pages.
- `wrangler.jsonc`: name `ualbanychem-site`, compatibility_date `2026-12-05`, assets.directory `./dist`, not_found_handling `404-page`, html_handling `auto-trailing-slash`. Wrangler is a devDependency.
- package.json scripts: dev, build (`astro build`), preview (`astro build && wrangler dev`), deploy (`astro build && wrangler deploy`).
- Cloudflare Workers Builds: production branch `main`, build command `npm run build`, deploy command `npx wrangler deploy`, root directory blank.
- URLs: landing page at `/`; each managed lab at `/<slug>/` (e.g., `/feldblyum/`), with its own Decap CMS 3 editor at `/<slug>/admin/`.
- Content: `src/content/labs/<slug>/` containing `settings.yaml`, `pages/{home,join,contact}.md`, `people/*.md`, `research/*.md`, `publications/*.md`, `news/*.md`. Collections are defined in `src/content.config.ts` with glob loaders over all labs (one shared schema); folders starting with `_` are excluded.
- Faculty list: `src/data/faculty.yaml` (name, slug, area, type: managed|redirect|independent, url). Images: `public/<slug>/uploads/`.
- Templates: `src/content/labs/_template/` and `public/_template/` (admin/index.html, admin/config.yml, uploads/.gitkeep). New managed lab = copy both, rename to the slug, replace `_template` with the slug in config.yml, add to faculty.yaml, add GitHub collaborators. Goal: about 10 minutes, browser-only. Known issue: `public/_template/admin/` is published at `/_template/admin/` (consider moving templates to a top-level `templates/` folder).
- Decap config per lab (`public/<slug>/admin/config.yml`): backend github, repo `ualbanychem/site`, branch `main`; `base_url: https://auth.ualbanychem.org` is COMMENTED OUT until Phase 4 (`auth_endpoint` defaults to `auth`); `local_backend: true`; media_folder `public/<slug>/uploads`; public_folder `/<slug>/uploads`; collections point ONLY at that lab's folder. This is a convenience, not a security boundary (editors get Write access to the whole repo; limited to the PI plus 1–2 students per lab).
- Login: a separate small Worker (sterlingwes/decap-proxy) at auth.ualbanychem.org using a GitHub OAuth app (callback `https://auth.ualbanychem.org/callback`).
- Faculty with external sites: Cloudflare Bulk Redirects from `ualbanychem.org/<name>`. Faculty wanting full control: their own separate repo served at `<name>.ualbanychem.org`, plus a redirect from `/<name>`.
- Do not touch the GitHub org "UAlbanyChemistry" (origin unknown).

### Status
- Done: domain on Cloudflare Registrar; GitHub org; local project at `C:\Users\jfeldblyum\Websites\ualbanychem-site`; site generated; `npm run build` works; local two-lab Decap test done (testlab removed); repo pushed to `ualbanychem/site` on `main`; Cloudflare Worker connected to the repo (Phase 3.4).
- Unconfirmed: org base permissions / second Owner / 2FA; `wrangler login`; zone SSL Full (strict), Always Use HTTPS, DNSSEC; whether each lab's Decap editor stays confined to its own folder; whether `/feldblyum/admin/` needs `index.html` on the dev server.

### Remaining steps
- 3.5 Watch first Cloudflare build (Node version, build, asset upload); test workers.dev: `/`, `/feldblyum/`, `/xyz/` (custom 404; note 404 may not work on Preview URLs).
- 3.6 Remove parking A/AAAA/CNAME records for @ and www (keep MX/TXT) — USER does this; attach Custom Domains ualbanychem.org and www.
- 3.7 Test live site (https, trailing-slash redirect, 404, www, http->https).
- 3.8 Test auto-deploy with a small commit.
- Optional: www -> apex 301 redirect; disable workers.dev after launch.
- Phase 4: deploy decap-proxy at auth.ualbanychem.org; USER creates GitHub OAuth app; USER types secrets via `wrangler secret put` (verify secret names against the sterlingwes/decap-proxy README); uncomment base_url; consider removing local_backend; test live editing with two labs.
- Phase 5: Cloudflare Bulk Redirects.
- Phase 6: onboarding procedure + ONBOARDING.md; enable Dependabot; check whether requiring org 2FA affects outside collaborators.

### Rules for the agent
- The user is not a web developer. Explain each step plainly, including where to click.
- Work one numbered step at a time. Before each step, state the plan and wait for the user's "go".
- STOP and hand off to the user for: browser sign-ins, creating the GitHub OAuth app, typing secret values, deleting DNS records, org security settings.
- Never write tokens, client secrets, or passwords into any file. This repo is PUBLIC.
- Never run destructive git commands (reset --hard, restore, checkout -- <file>, clean, push --force, branch -D) or delete files without explicit approval, and only after confirming all work is committed.
- Show `git status` before every commit; commit after each completed step with a clear message.
- After each code change, run `npm run build` and report the result.
- Verify version-sensitive details (Cloudflare, Astro 7, Decap, decap-proxy) against current official docs; say what you could not verify. Never use Benchchem.