(() => {
  const apiOrigin = ['localhost', '127.0.0.1'].includes(location.hostname)
    ? 'http://localhost:8787'
    : 'https://editor-api.ualbanychem.org';
  const isAdminPage = document.body.dataset.editorAdmin === 'true';
  const slugMatch = location.pathname.match(/^\/([a-z0-9]+(?:-[a-z0-9]+)*)\/admin(?:\/index\.html)?\/?$/);
  const labSlug = slugMatch?.[1] || '';
  const app = document.querySelector('#editor-app');

  if (!app) return;

  const escapeHtml = (value) => String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');

  const request = async (path, options = {}) => {
    const response = await fetch(`${apiOrigin}${path}`, {
      ...options,
      credentials: 'include',
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
    });
    const result = response.status === 204 ? null : await response.json();
    if (!response.ok) throw new Error(result?.error || 'The request could not be completed.');
    return result;
  };

  const setMessage = (element, text, isError = false) => {
    if (!element) return;
    element.textContent = text;
    element.className = `message${isError ? ' error' : ''}`;
  };

  const renderSignIn = () => {
    app.innerHTML = `
      <section class="panel" aria-labelledby="sign-in-title">
        <h2 id="sign-in-title">Sign in to the website editor</h2>
        <p class="muted">Use the email address your site administrator added. We’ll send a one-time code; no password or GitHub account is needed.</p>
        <form id="request-code" class="form-stack">
          <label>Email address
            <input name="email" type="email" autocomplete="email" required maxlength="254">
          </label>
          <button type="submit">Email me a sign-in code</button>
        </form>
        <form id="verify-code" class="form-stack" hidden>
          <p id="code-sent" class="muted"></p>
          <label>Six-digit code
            <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>
          </label>
          <label class="check-row">
            <input name="remember" type="checkbox">
            <span>Keep me signed in for 30 days <span class="muted">(only on a personal device)</span></span>
          </label>
          <div class="button-row">
            <button type="submit">Sign in</button>
            <button id="change-email" type="button" class="secondary">Use a different email</button>
          </div>
        </form>
        <p id="sign-in-message" class="message" role="status" aria-live="polite"></p>
      </section>`;

    const requestForm = app.querySelector('#request-code');
    const verifyForm = app.querySelector('#verify-code');
    const message = app.querySelector('#sign-in-message');
    let email = '';

    requestForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = requestForm.querySelector('button');
      button.disabled = true;
      setMessage(message, 'Sending your code…');
      email = new FormData(requestForm).get('email').toString().trim();
      try {
        const result = await request('/api/auth/request-code', {
          method: 'POST',
          body: JSON.stringify({ email }),
        });
        requestForm.hidden = true;
        verifyForm.hidden = false;
        app.querySelector('#code-sent').textContent = `If ${email} is approved for editing, a code will arrive shortly. It expires in 10 minutes.`;
        setMessage(message, result.message);
        verifyForm.querySelector('input[name="code"]').focus();
      } catch (error) {
        setMessage(message, error.message, true);
      } finally {
        button.disabled = false;
      }
    });

    verifyForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = verifyForm.querySelector('button[type="submit"]');
      button.disabled = true;
      setMessage(message, 'Checking your code…');
      const formData = new FormData(verifyForm);
      try {
        await request('/api/auth/verify-code', {
          method: 'POST',
          body: JSON.stringify({
            email,
            code: formData.get('code').toString(),
            remember: formData.has('remember'),
          }),
        });
        await loadWorkspace();
      } catch (error) {
        setMessage(message, error.message, true);
      } finally {
        button.disabled = false;
      }
    });

    app.querySelector('#change-email').addEventListener('click', () => {
      verifyForm.hidden = true;
      requestForm.hidden = false;
      setMessage(message, '');
      requestForm.querySelector('input[name="email"]').focus();
    });
  };

  const renderHeader = (title, subtitle, link = '/', canSignOut = () => true, onSignOut = () => {}) => {
    app.innerHTML = `
      <header class="editor-header">
        <div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(subtitle)}</p></div>
        <div class="button-row">
          ${link ? `<a href="${escapeHtml(link)}">View website</a>` : ''}
          <button id="sign-out" type="button" class="secondary">Sign out</button>
        </div>
      </header>
      <main class="editor-main" id="editor-workspace"></main>`;
    app.querySelector('#sign-out').addEventListener('click', async () => {
      if (!canSignOut()) return;
      try {
        await request('/api/auth/logout', { method: 'POST' });
        onSignOut();
        renderSignIn();
      } catch (error) {
        const workspace = app.querySelector('#editor-workspace');
        if (workspace) workspace.insertAdjacentHTML('afterbegin', `<p class="message error">${escapeHtml(error.message)}</p>`);
      }
    });
  };

  const renderLab = async (session) => {
    if (!labSlug) {
      app.innerHTML = '<section class="panel"><h2>Editor page not found</h2><p>Open the editor from a lab website link.</p></section>';
      return;
    }

    app.innerHTML = '<section class="panel"><p>Loading your website and publications…</p></section>';
    const loadContent = async () => {
      const path = `/api/labs/${encodeURIComponent(labSlug)}`;
      const result = await request(`${path}?paged=1`);
      let offset = 0;
      while (offset < result.publicationTotal) {
        const batch = await request(`${path}/publications/batch?head=${encodeURIComponent(result.publicationHead)}&offset=${offset}`);
        if (!Array.isArray(batch.publications) || batch.total !== result.publicationTotal
          || !Number.isSafeInteger(batch.next) || batch.next <= offset || batch.next > batch.total
          || batch.publications.length !== batch.next - offset) {
          throw new Error('Publications could not be loaded safely. Refresh and try again.');
        }
        result.content.publications.push(...batch.publications);
        offset = batch.next;
      }
      return result;
    };
    const initial = await loadContent();
    let content = initial.content;
    let publicationHead = initial.publicationHead;
    const siteName = content.settings.group_name || content.faculty.name;
    const pageTypes = [
      ['home', 'Home'],
      ['research', 'Research'],
      ['people', 'People'],
      ['publications', 'Publications'],
      ['instrumentation', 'Instrumentation'],
      ['teaching', 'Teaching'],
      ['join', 'Join'],
      ['news', 'News'],
      ['contact', 'Contact'],
    ];
    const entrySections = ['people', 'research', 'publications', 'news'];
    const defaultPeopleGroups = [
      { id: 'professor', name: 'The Professor' },
      { id: 'postdoctoral', name: 'Postdoctoral Scholars' },
      { id: 'phd', name: 'Ph.D. Students' },
      { id: 'ms', name: 'M.S. Students' },
      { id: 'graduate', name: 'Graduate Students' },
      { id: 'bs', name: 'B.S. Students' },
      { id: 'technician', name: 'Technician' },
    ];
    const peopleGroups = () => {
      const configured = content.settings.people_sections?.groups || [];
      return [
        ...configured,
        ...defaultPeopleGroups.filter((group) => !configured.some((item) => item.id === group.id)),
      ].map((group) => ({
        ...defaultPeopleGroups.find((item) => item.id === group.id),
        visible: true,
        ...group,
      }));
    };
    const pageName = (key, fallback) =>
      content.settings.page_names?.[key]
      || content.pages.find((page) => page.id === key)?.title
      || fallback;
    const field = (name, label, value = '', type = 'text', advanced = false) => `
      <label class="${advanced ? 'advanced-field' : ''}"${advanced && !advancedMode ? ' hidden' : ''}>${escapeHtml(label)}
        <input name="${escapeHtml(name)}" type="${type}" value="${escapeHtml(value)}">
      </label>`;
    const imageField = (name, label, value = '', advanced = false) => `
      <label class="image-field ${advanced ? 'advanced-field' : ''}"${advanced && !advancedMode ? ' hidden' : ''}>${escapeHtml(label)}
        <input name="${escapeHtml(name)}" type="text" value="${escapeHtml(value)}" placeholder="/${escapeHtml(labSlug)}/uploads/image.jpg">
        <span class="image-help">Paste an image address or choose an image file to upload.</span>
        <input type="file" accept="image/jpeg,image/png,image/webp,image/gif" data-upload-for="${escapeHtml(name)}">
      </label>`;
    let section = 'settings';
    let selectedEntry = {};
    let advancedMode = false;
    let advancedSettingsOpened = false;
    let dirty = false;
    const dirtyForms = new Set();
    let statusText = '';
    let statusIsError = false;
    let orcidPreview = null;
    let orcidImporting = false;
    const discardChanges = () => !dirty
      || confirm('You have unsaved changes. Discard them and continue?');
    const discardOtherFormChanges = (form) =>
      ![...dirtyForms].some((item) => item !== form)
      || confirm('Other sections on this tab have unsaved changes. Discard them and continue?');
    const warnBeforeLeaving = (event) => {
      if (dirty || orcidImporting) event.preventDefault();
    };
    window.addEventListener('beforeunload', warnBeforeLeaving);
    renderHeader(
      `${siteName} editor`,
      `Signed in as ${session.user.email}`,
      `/${labSlug}/`,
      discardChanges,
      () => window.removeEventListener('beforeunload', warnBeforeLeaving),
    );
    const workspace = app.querySelector('#editor-workspace');

    const refresh = async () => {
      const current = await loadContent();
      content = current.content;
      publicationHead = current.publicationHead;
    };

    const publish = async (method, collection, id, data, confirmation = 'Save and publish this change? It will be committed to the website and the live site will rebuild.') => {
      if (!confirm(confirmation)) return;
      statusText = 'Saving your change…';
      statusIsError = false;
      renderStatus();
      const submitButtons = workspace.querySelectorAll('form button[type="submit"]');
      submitButtons.forEach((button) => { button.disabled = true; });
      let saved;
      try {
        saved = await request(`/api/labs/${encodeURIComponent(labSlug)}`, {
          method,
          body: JSON.stringify({ collection, id, data }),
        });
      } catch (error) {
        statusText = error.message;
        statusIsError = true;
        renderStatus();
        submitButtons.forEach((button) => { button.disabled = false; });
        return;
      }
      if (method === 'POST') selectedEntry = { id };
      statusText = saved.message;
      try {
        await refresh();
        statusIsError = false;
      } catch {
        statusText = 'Your change was saved, but the editor could not reload the latest content. Refresh this page to see it.';
        statusIsError = true;
      }
      renderSection();
    };

    const uploadImages = (form) => {
      form.querySelectorAll('input[type="file"][data-upload-for]').forEach((input) => {
        if (input.dataset.uploadBound === 'true') return;
        input.dataset.uploadBound = 'true';
        input.addEventListener('change', async () => {
          const file = input.files[0];
          if (!file) return;
          if (file.size > 5 * 1024 * 1024) {
            statusText = 'Images must be smaller than 5 MB.';
            statusIsError = true;
            renderStatus();
            input.value = '';
            return;
          }
          if (!confirm(`Upload “${file.name}” now? The image will be added to your website files. Save the page afterward to show it on the site.`)) {
            input.value = '';
            return;
          }
          const button = form.querySelector('button[type="submit"]');
          button.disabled = true;
          statusText = 'Uploading image…';
          statusIsError = false;
          renderStatus();
          try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            let binary = '';
            for (let index = 0; index < bytes.length; index += 0x8000) {
              binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
            }
            const result = await request(`/api/labs/${encodeURIComponent(labSlug)}/uploads`, {
              method: 'POST',
              body: JSON.stringify({
                name: file.name,
                contentType: file.type,
                base64: btoa(binary),
              }),
            });
            form.elements.namedItem(input.dataset.uploadFor).value = result.path;
            dirty = true;
            dirtyForms.add(form);
            statusText = result.message;
            statusIsError = false;
            renderStatus();
          } catch (error) {
            statusText = error.message;
            statusIsError = true;
            renderStatus();
          } finally {
            button.disabled = false;
            input.value = '';
          }
        });
      });
    };

    const renderStatus = () => {
      const status = workspace.querySelector('#editor-status');
      if (!status) return;
      status.textContent = statusText;
      status.className = `status-line${statusIsError ? ' error' : ''}`;
      const banner = workspace.querySelector('#floating-status');
      banner.hidden = !statusText;
      banner.classList.toggle('error', statusIsError);
    };

    const markdownEditor = (name, value, label = 'Text', advanced = false) => `
      <div class="markdown-field${advanced ? ' advanced-field' : ''}"${advanced && !advancedMode ? ' hidden' : ''}>
        <label for="${escapeHtml(name)}">${escapeHtml(label)}</label>
        <div class="format-tools" aria-label="Text formatting">
          <button type="button" class="secondary format-button" data-before="**" data-after="**" aria-label="Bold">Bold</button>
          <button type="button" class="secondary format-button" data-before="*" data-after="*" aria-label="Italic">Italic</button>
          <button type="button" class="secondary format-button" data-before="## " data-after="" aria-label="Heading">Heading</button>
          <button type="button" class="secondary format-button" data-before="[" data-after="](https://)" aria-label="Link">Link</button>
        </div>
        <textarea id="${escapeHtml(name)}" name="${escapeHtml(name)}" rows="12" spellcheck="true">${escapeHtml(value)}</textarea>
        <small class="muted">Type normally; use the buttons for common formatting. Changes publish when you save.</small>
        <small class="advanced-hint"${advancedMode ? '' : ' hidden'}>Advanced: this field is Markdown source. Headings use #, lists use - item, and links use [text](URL).</small>
      </div>`;

    const renderSettings = () => {
      const settings = content.settings;
      const heroImages = Array.isArray(settings.hero_images) ? settings.hero_images : [];
      return `
        <section class="editor-card">
          <h2>Website appearance</h2>
          <p class="muted">Start with the main details. You can see the live site in another tab and publish each section when it is ready.</p>
          <form id="settings-form" class="form-grid">
            ${field('group_name', 'Lab or group name', settings.group_name || '')}
            ${field('pi', 'Principal investigator', settings.pi || '')}
            ${field('tagline', 'Short description', settings.tagline || '')}
            <label>Website template
              <select name="theme">
                ${[
                  ['feldblyum', 'Feldblyum Lab'],
                  ['mosaic', 'Photo Mosaic'],
                  ['celestial', 'Celestial'],
                  ['take2', 'Take 2'],
                  ['wendlandt', 'Workflow'],
                  ['wanglab', 'Scenic'],
                  ['chakraborty', 'UAlbany Zen'],
                ].map(([value, label]) => `<option value="${value}"${settings.theme === value ? ' selected' : ''}>${label}</option>`).join('')}
              </select>
            </label>
            ${imageField('logo', 'Logo', settings.logo || '')}
            <fieldset class="image-list">
              <legend>Homepage research photos (up to 3)</legend>
              <div id="hero-image-fields">
                ${heroImages.map((item, index) => imageField(`hero_image_${index}`, `Photo ${index + 1}`, item.image || '')).join('')}
              </div>
              <button type="button" id="add-hero-image" class="secondary">Add a homepage photo</button>
            </fieldset>
            <label class="advanced-field"${advancedMode ? '' : ' hidden'}>Primary accent color
              <input name="primary_color" type="color" value="${escapeHtml(settings.primary_color || '#47156a')}">
            </label>
            <button type="submit">Save and publish website settings</button>
          </form>
        </section>`;
    };

    const renderPages = () => {
      return `
        <section class="editor-card">
          <h2>Pages</h2>
          <p class="muted">Choose the name shown on the website and whether each page is public. Hidden pages and their direct addresses become unavailable after the website rebuilds; their saved content remains in the editor.</p>
          <form id="page-settings-form" class="form-stack">
            <div class="page-table-wrap">
              <table class="page-table">
                <thead><tr><th scope="col">Page type</th><th scope="col">Displayed page name</th><th scope="col">Show page?</th></tr></thead>
                <tbody>${pageTypes.map(([key, label]) => {
                  const name = pageName(key, label);
                  return `<tr>
                    <th scope="row">${escapeHtml(label)}</th>
                    <td><input name="name_${key}" aria-label="Displayed page name for ${escapeHtml(label)}" maxlength="200" required value="${escapeHtml(name)}"></td>
                    <td><input type="checkbox" name="visible_${key}" aria-label="Show ${escapeHtml(label)} page"${content.settings.navigation?.[key] !== false ? ' checked' : ''}></td>
                  </tr>`;
                }).join('')}</tbody>
              </table>
            </div>
            <p class="muted">Hidden pages do not appear in the editor tabs. Save these settings to update the public website. Hiding Home makes the lab’s main address unavailable. Hidden content and images may still be public in the repository.</p>
            <button type="submit">Save and publish page settings</button>
          </form>
        </section>`;
    };

    const renderPage = () => {
      const page = content.pages.find((item) => item.id === section);
      const label = pageTypes.find(([key]) => key === section)[1];
      const links = Array.isArray(content.settings.links)
        ? content.settings.links.map((link) => `${link.label} | ${link.url}`).join('\n')
        : '';
      return `<section class="editor-card">
          <h2>${escapeHtml(pageName(section, label))}</h2>
          ${section === 'home' ? `<form id="home-settings-form" class="form-stack">
            ${imageField('banner', 'Homepage banner', content.settings.banner || '')}
            <button type="submit">Save and publish homepage banner</button>
          </form>` : ''}
          ${section === 'contact' ? `<form id="contact-settings-form" class="form-stack">
            ${field('contact_email', 'Contact email', content.settings.contact_email || '', 'email')}
            <label>Postal address
              <textarea name="address" rows="4">${escapeHtml(content.settings.address || '')}</textarea>
            </label>
            <label class="advanced-field"${advancedMode ? '' : ' hidden'}>Additional links (one per line: label | URL)
              <textarea name="links" rows="4" placeholder="University at Albany | https://www.albany.edu/">${escapeHtml(links)}</textarea>
            </label>
            <button type="submit">Save and publish contact details</button>
          </form>` : ''}
          ${section === 'home' && (content.settings.theme || 'feldblyum') === 'feldblyum' && !page?.show_text ? '<p class="muted">This text will appear on your home page after you save it.</p>' : ''}
          <form id="page-form" class="form-stack">
            ${markdownEditor('body', page?.body || '', 'Page text')}
            <button type="submit">Save and publish this page</button>
          </form>
        </section>`;
    };

    const collectionFields = {
      people: [
        ['name', 'Name', 'text', false],
        ['role', 'Role or position', 'text', false],
        ['section', 'Section', 'select', false],
        ['email', 'Email', 'email', false],
        ['photo', 'Photo', 'image', false],
        ['body', 'Biography', 'markdown', false],
      ],
      research: [
        ['title', 'Topic title', 'text', false],
        ['image', 'Photo', 'image', false],
        ['order', 'Display order (optional)', 'number', true],
        ['body', 'Description', 'markdown', false],
      ],
      publications: [
        ['authors', 'Authors', 'text', false],
        ['title', 'Publication title', 'text', false],
        ['journal', 'Journal', 'text', false],
        ['year', 'Year', 'text', false],
        ['volume', 'Volume', 'text', false],
        ['issue', 'Issue', 'text', false],
        ['pages', 'Page numbers', 'text', false],
        ['doi', 'DOI', 'text', false],
        ['url', 'URL', 'text', false],
        ['image', 'TOC image', 'image', false],
        ['body', 'Additional details (optional)', 'markdown', true],
      ],
      news: [
        ['title', 'News title', 'text', false],
        ['date', 'Date', 'date', false],
        ['image', 'Photo (optional)', 'image', false],
        ['body', 'News text', 'markdown', false],
      ],
    };
    const summaries = {
      people: (item) => item.name,
      research: (item) => item.title,
      publications: (item) => item.title,
      news: (item) => item.title,
    };
    const sortedPeople = () => [...content.people].sort((a, b) =>
      (a.order ?? 999) - (b.order ?? 999) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const actionIcon = (kind) => kind === 'alumni'
      ? '<span aria-hidden="true" class="alumni-icon">A</span>'
      : kind === 'delete'
        ? '<span aria-hidden="true" class="delete-icon">×</span>'
        : kind === 'edit'
          ? '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 20l4-.8L20 7.2 16.8 4 4.8 16zM14.8 6l3.2 3.2"/></svg>'
        : '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13M10 10v7m4-7v7"/></svg>';
    const renderPeople = () => {
      const people = sortedPeople();
      const groups = peopleGroups();
      const group = (title, items, kind) => `
        <section class="people-group${kind === 'removed' ? ' advanced-field' : ''}"${kind === 'removed' && !advancedMode ? ' hidden' : ''}>
          <h3>${escapeHtml(title)}</h3>
          ${items.length ? `<ol class="people-list">${items.map((person, index) => `
            <li class="people-row" data-person-id="${escapeHtml(person.id)}"${kind === 'current' ? ' draggable="true"' : ''}>
              <span class="person-identity">
                <button type="button" class="icon-button secondary" data-person-action="edit" data-id="${escapeHtml(person.id)}" aria-label="Edit ${escapeHtml(person.name || person.id)}" title="Edit person">${actionIcon('edit')}</button>
                <span class="person-name">${escapeHtml(person.name || person.id)}</span>
              </span>
              <span class="person-actions">
                ${kind === 'current' ? `
                  <button type="button" class="icon-button secondary" data-person-action="up" data-id="${escapeHtml(person.id)}" aria-label="Move ${escapeHtml(person.name)} up" title="Move up"${index === 0 ? ' disabled' : ''}>↑</button>
                  <button type="button" class="icon-button secondary" data-person-action="down" data-id="${escapeHtml(person.id)}" aria-label="Move ${escapeHtml(person.name)} down" title="Move down"${index === items.length - 1 ? ' disabled' : ''}>↓</button>
                  <button type="button" class="icon-button secondary" data-person-action="alumni" data-id="${escapeHtml(person.id)}" aria-label="Move ${escapeHtml(person.name)} to alumni" title="Move to alumni">${actionIcon('alumni')}</button>` : ''}
                ${kind !== 'current' ? `<button type="button" class="secondary" data-person-action="current" data-id="${escapeHtml(person.id)}">Move to current</button>` : ''}
                ${kind === 'removed' ? `<button type="button" class="secondary" data-person-action="alumni" data-id="${escapeHtml(person.id)}">Move to alumni</button>` : ''}
                ${kind !== 'removed' ? `<button type="button" class="icon-button secondary" data-person-action="remove" data-id="${escapeHtml(person.id)}" aria-label="Remove ${escapeHtml(person.name)} from the page" title="Remove from page">${actionIcon('remove')}</button>` : ''}
                <button type="button" class="icon-button danger advanced-field" data-person-action="delete" data-id="${escapeHtml(person.id)}" aria-label="Permanently delete ${escapeHtml(person.name)}" title="Permanently delete"${advancedMode ? '' : ' hidden'}>${actionIcon('delete')}</button>
              </span>
            </li>`).join('')}</ol>` : '<p class="muted">No people in this list.</p>'}
        </section>`;
      const current = people.filter((person) => !person.removed && !person.alumni);
      const visibleGroups = groups.filter((item) => item.visible);
      const currentLists = content.settings.people_sections?.enabled
        ? [
            ...visibleGroups.map((item) => group(item.name, current.filter((person) => person.section === item.id), 'current')),
            group('Other members', current.filter((person) => !visibleGroups.some((item) => item.id === person.section)), 'current'),
          ].join('')
        : group('Current members', current, 'current');
      return `
        <section class="editor-card">
          <h2>People</h2>
          <p class="muted">Drag current members to reorder them, or use the arrow buttons. Save the order when you are finished. When separate sections are on, this order applies within each section.</p>
          <form id="people-settings-form" class="form-stack">
            <label class="check-row"><input name="show_alumni" type="checkbox"${content.settings.show_alumni !== false ? ' checked' : ''}><span>Show an alumni section on the People page</span></label>
            <label class="check-row"><input name="separate_sections" type="checkbox"${content.settings.people_sections?.enabled ? ' checked' : ''}><span>Separate sections</span></label>
            <div id="people-section-settings"${content.settings.people_sections?.enabled ? '' : ' hidden'}>
              <p class="muted">Choose which sections to use and edit their names. Assign each person to a section below. People without an active section appear under Other members.</p>
              <div class="page-table-wrap">
                <table class="page-table">
                  <thead><tr><th scope="col">Section</th><th scope="col">Displayed name</th><th scope="col">Show section?</th></tr></thead>
                  <tbody>${groups.map((item) => `<tr>
                    <th scope="row">${escapeHtml(defaultPeopleGroups.find((group) => group.id === item.id).name)}</th>
                    <td><input name="group_name_${item.id}" aria-label="Displayed name for ${escapeHtml(defaultPeopleGroups.find((group) => group.id === item.id).name)}" maxlength="200"${content.settings.people_sections?.enabled ? ' required' : ''} value="${escapeHtml(item.name)}"></td>
                    <td><input type="checkbox" name="group_visible_${item.id}" aria-label="Show ${escapeHtml(defaultPeopleGroups.find((group) => group.id === item.id).name)} section"${item.visible ? ' checked' : ''}></td>
                  </tr>`).join('')}</tbody>
                </table>
              </div>
            </div>
            <button type="submit">Save and publish people settings</button>
          </form>
          <button type="button" id="new-entry" class="secondary">Add a person</button>
          <form id="people-order-form">
            ${currentLists}
            <button type="submit" class="save-order" disabled>Save and publish member order</button>
          </form>
          ${group('Alumni', people.filter((person) => !person.removed && person.alumni), 'alumni')}
          ${group('Removed people', people.filter((person) => person.removed), 'removed')}
        </section>`;
    };
    const renderPublications = () => {
      const order = new Map((content.settings.publication_order || []).map((id, index) => [id, index]));
      const publications = [...content.publications].sort((a, b) => {
        const left = String(a.year ?? '');
        const right = String(b.year ?? '');
        return Number(/^\d+$/.test(right)) - Number(/^\d+$/.test(left))
          || right.localeCompare(left, undefined, { numeric: true })
          || (left === right ? (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) : 0);
      });
      const firstAuthor = (authors) => {
        const first = String(authors || '').split(/[,;]|\s+(?:and|&)\s+/i)[0].trim();
        const words = first.split(/\s+/).filter(Boolean);
        while (words.length > 1 && /^(?:(?:[A-Z]\.)+|[A-Z]{1,3})$/.test(words.at(-1))) words.pop();
        return words.at(-1) || 'Author not specified';
      };
      return `<section class="editor-card">
          <h2>Publications</h2>
          <p class="muted">Publications are sorted by year. Drag a paper or use the arrows to reorder papers within the same year, then save the order. Choose the pencil to edit or the trashcan to remove one.</p>
          <button type="button" id="new-entry" class="secondary">Add a publication</button>
          <details class="orcid-import"${orcidPreview ? ' open' : ''}>
            <summary>Import from ORCID</summary>
            <p class="muted">Find public works, choose the ones to add, and confirm before publishing. Existing publications are skipped.</p>
            <form id="orcid-search" class="form-stack">
              <label>ORCID iD or profile address
                <input name="orcid" type="text" placeholder="0000-0002-1825-0097" value="${escapeHtml(orcidPreview?.orcid || '')}" required>
              </label>
              <button type="submit" class="secondary">Find publications</button>
            </form>
            <div id="orcid-results" aria-live="polite"></div>
          </details>
          ${publications.length ? `<form id="publication-order-form"><ol class="people-list publication-list">${publications.map((publication, index) => `
            <li class="people-row" draggable="true" data-publication-id="${escapeHtml(publication.id)}" data-year="${escapeHtml(String(publication.year ?? ''))}">
              <span class="person-identity">
                <button type="button" class="icon-button secondary" data-publication-action="edit" data-id="${escapeHtml(publication.id)}" aria-label="Edit ${escapeHtml(publication.title || publication.id)}" title="Edit publication">${actionIcon('edit')}</button>
                <span class="person-name"><span class="publication-number">${index + 1}</span>. ${publication.authors === 'Authors not provided by ORCID' ? escapeHtml(publication.authors) : `${escapeHtml(firstAuthor(publication.authors))} et al.`}, ${escapeHtml(publication.year === '' || publication.year == null ? 'Year not specified' : publication.year)}, ${escapeHtml(publication.journal || 'Journal not specified')}</span>
              </span>
              <span class="person-actions">
                <button type="button" class="icon-button secondary" data-publication-action="up" data-id="${escapeHtml(publication.id)}" aria-label="Move ${escapeHtml(publication.title || publication.id)} up" title="Move up"${index === 0 || String(publications[index - 1].year ?? '') !== String(publication.year ?? '') ? ' disabled' : ''}>↑</button>
                <button type="button" class="icon-button secondary" data-publication-action="down" data-id="${escapeHtml(publication.id)}" aria-label="Move ${escapeHtml(publication.title || publication.id)} down" title="Move down"${index === publications.length - 1 || String(publications[index + 1].year ?? '') !== String(publication.year ?? '') ? ' disabled' : ''}>↓</button>
                <button type="button" class="icon-button secondary" data-publication-action="remove" data-id="${escapeHtml(publication.id)}" aria-label="Remove ${escapeHtml(publication.title || publication.id)}" title="Remove publication">${actionIcon('remove')}</button>
              </span>
            </li>`).join('')}</ol><button type="submit" class="save-order" disabled>Save order</button></form>` : '<p class="muted">No publications yet.</p>'}
        </section>`;
    };
    const renderCollection = () => {
      const list = section === 'people' ? renderPeople() : section === 'publications' ? renderPublications() : '';
      const listBased = section === 'people' || section === 'publications';
      if (listBased && !selectedEntry.editing) return list;
      const records = content[section] || [];
      const existing = records.find((item) => item.id === selectedEntry.id);
      const item = existing || selectedEntry.data || {};
      const collectionTitle = pageTypes.find(([key]) => key === section)[1];
      const formFields = collectionFields[section].map(([name, label, type, advanced]) => {
        const hidden = advanced && !advancedMode ? ' hidden' : '';
        const rawValue = item[name] ?? '';
        const value = type === 'date' ? String(rawValue).slice(0, 10) : rawValue;
        if (type === 'select') {
          if (!content.settings.people_sections?.enabled) return '';
          return `<label>${escapeHtml(label)}
            <select name="${name}">
              <option value="">Not assigned</option>
              ${peopleGroups().map((group) => `<option value="${group.id}"${value === group.id ? ' selected' : ''}>${escapeHtml(group.name)}${group.visible ? '' : ' (off)'}</option>`).join('')}
            </select>
          </label>`;
        }
        if (type === 'markdown') return markdownEditor(name, value, label, advanced);
        if (type === 'image') return imageField(name, label, value, advanced);
        if (type === 'checkbox') {
          return `<label class="check-row advanced-field"${hidden}><input name="${name}" type="checkbox"${value ? ' checked' : ''}><span>${escapeHtml(label)}</span></label>`;
        }
        return field(name, label, value, type, advanced);
      }).join('');
      const options = records.map((entry) => `
        <option value="${escapeHtml(entry.id)}"${entry.id === selectedEntry.id ? ' selected' : ''}${section === 'people' && entry.removed ? ` class="advanced-field"${advancedMode ? '' : ' hidden'}` : ''}>
          ${escapeHtml(summaries[section](entry) || entry.id)}
        </option>`).join('');
      return `
        ${list}
        <section class="editor-card${section === 'people' && item.removed ? ' advanced-field' : ''}"${section === 'people' && item.removed && !advancedMode ? ' hidden' : ''}>
          <h2>${section === 'people' ? 'Edit a person' : section === 'publications' ? 'Edit a publication' : escapeHtml(collectionTitle)}</h2>
          ${!listBased ? `<div class="collection-controls">
            <label>Choose an item
              <select id="entry-picker">${!selectedEntry.id ? '<option value="" selected>New item</option>' : ''}${options || '<option value="">No items yet</option>'}</select>
            </label>
            <button type="button" id="new-entry" class="secondary">Add ${section === 'people' ? 'a person' : section === 'news' ? 'a news post' : section === 'research' ? 'a research topic' : 'a publication'}</button>
          </div>` : ''}
          <form id="entry-form" class="form-grid">
            ${formFields}
            <button type="submit">${existing ? 'Save and publish changes' : 'Publish this item'}</button>
            ${listBased ? '<button type="button" id="close-entry" class="secondary">Close</button>' : ''}
          </form>
        </section>`;
    };

    const renderSection = () => {
      dirty = false;
      dirtyForms.clear();
      advancedSettingsOpened = advancedMode;
      workspace.innerHTML = `
        <div class="editor-topline">
          <label class="advanced-toggle check-row">
            <input id="advanced-mode" type="checkbox"${advancedMode ? ' checked' : ''}>
            <span>Advanced settings <small class="muted">Show extra controls</small></span>
          </label>
        </div>
        <div class="floating-status${statusIsError ? ' error' : ''}" id="floating-status"${statusText ? '' : ' hidden'}>
          <p class="status-line${statusIsError ? ' error' : ''}" id="editor-status" role="status" aria-live="polite">${escapeHtml(statusText)}</p>
          <button type="button" id="dismiss-status" class="secondary" aria-label="Dismiss message">×</button>
        </div>
        <div class="editor-layout">
          <nav class="editor-sections" aria-label="Website editing sections">
            ${[['settings', 'Website'], ['pages', 'Pages'], ...pageTypes].map(([key, label]) => `
              <button type="button" data-section="${key}" class="${section === key ? 'selected' : 'secondary'}"${content.settings.navigation?.[key] === false ? ' hidden' : ''}>
                ${escapeHtml(key === 'settings' || key === 'pages' ? label : pageName(key, label))}${entrySections.includes(key) ? `<span>${content[key].length}</span>` : ''}
              </button>`).join('')}
          </nav>
          <div class="editor-section" id="editor-section">
            ${section === 'settings' ? renderSettings()
              : section === 'pages' ? renderPages()
                : entrySections.includes(section) ? renderCollection() : renderPage()}
          </div>
        </div>`;

      workspace.querySelector('#dismiss-status').addEventListener('click', () => {
        statusText = '';
        renderStatus();
      });
      workspace.querySelector('#advanced-mode').addEventListener('change', (event) => {
        if (!event.target.checked && section === 'people'
          && content.people.some((person) => person.id === selectedEntry.id && person.removed)) {
          if (!discardChanges()) {
            event.target.checked = true;
            return;
          }
          advancedMode = false;
          selectedEntry = {};
          renderSection();
          return;
        }
        advancedMode = event.target.checked;
        if (advancedMode) advancedSettingsOpened = true;
        workspace.querySelectorAll('.advanced-field, .advanced-hint').forEach((element) => {
          element.hidden = !advancedMode;
        });
      });
      workspace.querySelectorAll('[data-section]').forEach((button) => {
        button.addEventListener('click', () => {
          if (button.dataset.section === section || !discardChanges()) return;
          section = button.dataset.section;
          selectedEntry = {};
          if (entrySections.includes(section) && section !== 'people' && section !== 'publications') {
            selectedEntry.id = content[section][0]?.id || '';
          }
          statusText = '';
          renderSection();
        });
      });
      workspace.querySelectorAll('.format-button').forEach((button) => {
        button.addEventListener('click', () => {
          const textarea = button.closest('.markdown-field').querySelector('textarea');
          const before = button.dataset.before;
          const after = button.dataset.after;
          const start = textarea.selectionStart;
          const end = textarea.selectionEnd;
          const selected = textarea.value.slice(start, end) || 'text';
          textarea.setRangeText(`${before}${selected}${after}`, start, end, 'select');
          textarea.dispatchEvent(new Event('input', { bubbles: true }));
          textarea.focus();
        });
      });

      workspace.querySelectorAll('#settings-form, #page-settings-form, #people-settings-form, #home-settings-form, #contact-settings-form, #page-form, #entry-form').forEach((form) => {
        form.addEventListener('input', () => { dirty = true; dirtyForms.add(form); });
        form.addEventListener('change', (event) => {
          if (event.target.type !== 'file') { dirty = true; dirtyForms.add(form); }
        });
      });

      const settingsForm = workspace.querySelector('#settings-form');
      if (settingsForm) {
        uploadImages(settingsForm);
        const addImageButton = settingsForm.querySelector('#add-hero-image');
        addImageButton.addEventListener('click', () => {
          const container = settingsForm.querySelector('#hero-image-fields');
          const count = container.querySelectorAll('.image-field').length;
          if (count >= 3) {
            statusText = 'You can add up to three homepage photos.';
            statusIsError = true;
            renderStatus();
            return;
          }
          container.insertAdjacentHTML('beforeend', imageField(`hero_image_${count}`, `Photo ${count + 1}`));
          uploadImages(settingsForm);
        });
        settingsForm.addEventListener('submit', async (event) => {
          event.preventDefault();
          if (!discardOtherFormChanges(settingsForm)) return;
          const data = new FormData(settingsForm);
          const next = {
            ...content.settings,
            group_name: data.get('group_name'),
            pi: data.get('pi'),
            tagline: data.get('tagline'),
            theme: data.get('theme'),
            logo: data.get('logo'),
            hero_images: Array.from(settingsForm.querySelectorAll('input[name^="hero_image_"]'))
              .map((input) => input.value.trim())
              .filter(Boolean)
              .map((image) => ({ image })),
          };
          if (advancedMode || advancedSettingsOpened) {
            next.primary_color = data.get('primary_color');
          }
          await publish('PUT', 'settings', 'settings', next);
        });
      }

      const homeSettingsForm = workspace.querySelector('#home-settings-form');
      if (homeSettingsForm) {
        uploadImages(homeSettingsForm);
        homeSettingsForm.addEventListener('submit', async (event) => {
          event.preventDefault();
          if (!discardOtherFormChanges(homeSettingsForm)) return;
          const data = new FormData(homeSettingsForm);
          await publish('PUT', 'settings', 'settings', {
            ...content.settings,
            banner: data.get('banner'),
            show_home_banner: true,
          });
        });
      }

      const contactSettingsForm = workspace.querySelector('#contact-settings-form');
      if (contactSettingsForm) {
        contactSettingsForm.addEventListener('submit', async (event) => {
          event.preventDefault();
          if (!discardOtherFormChanges(contactSettingsForm)) return;
          const data = new FormData(contactSettingsForm);
          const next = {
            ...content.settings,
            contact_email: data.get('contact_email'),
            address: data.get('address'),
          };
          if (advancedMode || advancedSettingsOpened) {
            next.links = String(data.get('links') || '')
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean)
              .map((line) => {
                const separator = line.indexOf('|');
                return separator < 0
                  ? { label: line, url: '' }
                  : { label: line.slice(0, separator).trim(), url: line.slice(separator + 1).trim() };
              });
          }
          await publish('PUT', 'settings', 'settings', next);
        });
      }

      const pageSettingsForm = workspace.querySelector('#page-settings-form');
      if (pageSettingsForm) {
        pageTypes.forEach(([key]) => {
          pageSettingsForm.elements.namedItem(`visible_${key}`).addEventListener('change', (event) => {
            workspace.querySelector(`[data-section="${key}"]`).hidden = !event.target.checked;
          });
        });
        pageSettingsForm.addEventListener('submit', async (event) => {
          event.preventDefault();
          if (!discardOtherFormChanges(pageSettingsForm)) return;
          const data = new FormData(pageSettingsForm);
          const navigation = { ...content.settings.navigation };
          const pageNames = { ...content.settings.page_names };
          pageTypes.forEach(([key]) => {
            navigation[key] = data.has(`visible_${key}`);
            pageNames[key] = String(data.get(`name_${key}`) || '').trim();
          });
          await publish('PUT', 'settings', 'settings', {
            ...content.settings,
            navigation,
            page_names: pageNames,
          }, 'Save these page settings and rebuild the public website? Hidden pages and their direct addresses will no longer be available.');
        });
      }

      const peopleSettingsForm = workspace.querySelector('#people-settings-form');
      if (peopleSettingsForm) {
        peopleSettingsForm.elements.namedItem('separate_sections').addEventListener('change', (event) => {
          const groupSettings = peopleSettingsForm.querySelector('#people-section-settings');
          groupSettings.hidden = !event.target.checked;
          groupSettings.querySelectorAll('input[type="text"]').forEach((input) => {
            input.required = event.target.checked;
          });
        });
        peopleSettingsForm.addEventListener('submit', async (event) => {
          event.preventDefault();
          if (!discardOtherFormChanges(peopleSettingsForm)) return;
          const data = new FormData(peopleSettingsForm);
          const groups = peopleGroups().map((group) => ({
            id: group.id,
            name: String(data.get(`group_name_${group.id}`) || '').trim(),
            visible: data.has(`group_visible_${group.id}`),
          }));
          if (groups.some((group) => !group.name)) {
            statusText = 'Each section needs a name. Turn on Separate sections to fix any empty names.';
            statusIsError = true;
            renderStatus();
            return;
          }
          await publish('PUT', 'settings', 'settings', {
            ...content.settings,
            show_alumni: data.has('show_alumni'),
            people_sections: {
              enabled: data.has('separate_sections'),
              groups,
            },
          });
        });
      }

      const pageForm = workspace.querySelector('#page-form');
      if (pageForm) {
        pageForm.addEventListener('submit', async (event) => {
          event.preventDefault();
          if (!discardOtherFormChanges(pageForm)) return;
          const data = new FormData(pageForm);
          await publish('PUT', 'pages', section, {
            title: content.pages.find((page) => page.id === section)?.title || '',
            body: data.get('body'),
          });
        });
      }

      if (entrySections.includes(section)) {
        const picker = workspace.querySelector('#entry-picker');
        if (picker) {
          picker.addEventListener('change', () => {
            if (!discardChanges()) {
              picker.value = selectedEntry.id || '';
              return;
            }
            selectedEntry = { id: picker.value };
            statusText = '';
            renderSection();
          });
        }
        workspace.querySelector('#new-entry').addEventListener('click', () => {
          if (!discardChanges()) return;
          selectedEntry = { id: '', data: {}, editing: section === 'people' || section === 'publications' };
          statusText = '';
          renderSection();
          if (section === 'people' || section === 'publications') {
            workspace.querySelector('#entry-form').scrollIntoView({ block: 'start' });
            workspace.querySelector('#entry-form input')?.focus({ preventScroll: true });
          }
        });
        const entryForm = workspace.querySelector('#entry-form');
        entryForm?.addEventListener('submit', async (event) => {
          event.preventDefault();
          if (!discardOtherFormChanges(entryForm)) return;
          const formData = new FormData(entryForm);
          const existing = (content[section] || []).find((item) => item.id === selectedEntry.id);
          const data = { ...existing };
          collectionFields[section].forEach(([name, , type]) => {
            if (type === 'checkbox') data[name] = formData.has(name);
            else if (type === 'number' && formData.get(name) !== '') data[name] = Number(formData.get(name));
            else if (type === 'number') delete data[name];
            else if (formData.has(name)) data[name] = formData.get(name);
          });
          const heading = data.name || data.title;
          const id = selectedEntry.id || String(heading || '').toLowerCase()
            .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          if (!id) {
            statusText = 'Add a title or name before publishing.';
            statusIsError = true;
            renderStatus();
            return;
          }
          await publish(selectedEntry.id ? 'PUT' : 'POST', section, id, data);
        });
        if (entryForm) uploadImages(entryForm);
        workspace.querySelector('#close-entry')?.addEventListener('click', () => {
          if (!discardChanges()) return;
          selectedEntry = {};
          renderSection();
        });
      }

      if (section === 'publications') {
        const searchForm = workspace.querySelector('#orcid-search');
        const results = workspace.querySelector('#orcid-results');
        const normalizedDoi = (value) => String(value || '').trim()
          .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '').trim().toLowerCase();
        const normalizedTitle = (value) => String(value || '').normalize('NFKC').toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        const renderOrcidResults = () => {
          if (!orcidPreview) { results.innerHTML = ''; return; }
          const publications = content.publications;
          const byDoi = new Set(publications.map((item) => normalizedDoi(item.doi)).filter(Boolean));
          const byTitle = new Set(publications.map((item) => normalizedTitle(item.title)).filter(Boolean));
          const bySource = new Set(publications.map((item) => item.orcid_work).filter(Boolean));
          results.innerHTML = orcidPreview.works.length ? `
            <form id="orcid-import-form" class="form-stack">
              <p>Choose publications to import. Author and citation details are retrieved when you import; review them afterward.</p>
              <button type="button" id="orcid-select" class="secondary">Select all available</button>
              <div class="orcid-results-list">${orcidPreview.works.map((work) => {
                const title = normalizedTitle(work.title);
                const duplicate = (work.doi && byDoi.has(normalizedDoi(work.doi)))
                  || (title && byTitle.has(title)) || bySource.has(`${orcidPreview.orcid}/${work.id}`);
                const unavailable = !title;
                return `<label class="orcid-result check-row">
                  <input type="checkbox" name="work" value="${escapeHtml(work.id)}"${duplicate || unavailable ? ' disabled' : ''}>
                  <span><strong>${escapeHtml(work.title || 'Untitled publication')}</strong>
                    <small>${escapeHtml([work.year, work.journal, work.doi && `DOI: ${work.doi}`].filter(Boolean).join(' · ') || work.type || 'No details provided')}
                    ${duplicate ? ' — already on this site' : unavailable ? ' — title missing; cannot import' : ''}</small>
                  </span>
                </label>`;
              }).join('')}</div>
              <button type="submit">Import selected publications</button>
            </form>` : '<p>No public publications were found on this ORCID record.</p>';
        };
        renderOrcidResults();
        searchForm.addEventListener('submit', async (event) => {
          event.preventDefault();
          const button = searchForm.querySelector('button');
          button.disabled = true;
          orcidPreview = null;
          renderOrcidResults();
          statusText = 'Finding publications on ORCID…';
          statusIsError = false;
          renderStatus();
          try {
            const id = new FormData(searchForm).get('orcid');
            orcidPreview = await request(`/api/labs/${encodeURIComponent(labSlug)}/orcid?id=${encodeURIComponent(id)}`);
            renderOrcidResults();
            statusText = '';
            renderStatus();
          } catch (error) {
            statusText = error.message;
            statusIsError = true;
            renderStatus();
          } finally {
            button.disabled = false;
          }
        });
        results.addEventListener('click', (event) => {
          if (event.target.id !== 'orcid-select') return;
          results.querySelectorAll('input[name="work"]:not(:disabled)').forEach((input) => {
            input.checked = true;
          });
        });
        results.addEventListener('submit', async (event) => {
          if (event.target.id !== 'orcid-import-form') return;
          event.preventDefault();
          const ids = new FormData(event.target).getAll('work');
          if (!ids.length) {
            statusText = 'Choose at least one publication to import.';
            statusIsError = true;
            renderStatus();
            return;
          }
          const warning = ids.length > 15 ? ' This may take a long time. Keep this page open until the import finishes.' : '';
          if (!discardChanges() || !confirm(`Import ${ids.length} selected publication${ids.length === 1 ? '' : 's'}? Existing entries will be skipped and the public website will rebuild.${warning}`)) return;
          statusText = `Importing publications: 0 of ${ids.length} checked…`;
          statusIsError = false;
          renderStatus();
          orcidImporting = true;
          const controls = [...app.querySelectorAll('button, input, select, textarea')];
          const previouslyDisabled = controls.map((control) => control.disabled);
          controls.forEach((control) => { control.disabled = true; });
          let processed = 0;
          let imported = 0;
          let skipped = 0;
          let missingAuthors = 0;
          let omittedUrls = 0;
          let importError = '';
          try {
            let scan = null;
            let checked = 0;
            let total = 0;
            do {
              const result = await request(`/api/labs/${encodeURIComponent(labSlug)}/orcid/scan`, {
                method: 'POST',
                body: JSON.stringify({ scan }),
              });
              if (!result.scan || !Number.isSafeInteger(result.checked) || !Number.isSafeInteger(result.total)
                || result.checked < 0 || result.checked > result.total
                || (result.total > 0 && result.checked <= checked)) {
                throw new Error('Existing publications could not be checked safely. Please try again.');
              }
              scan = result.scan;
              checked = result.checked;
              total = result.total;
              statusText = `Checking existing publications: ${checked} of ${total}…`;
              renderStatus();
            } while (checked < total);
            while (processed < ids.length) {
              const remainingSlots = Math.max(0, 2000 - total - imported);
              const batch = ids.slice(processed, processed + (remainingSlots ? Math.min(15, remainingSlots) : 15));
              const result = await request(`/api/labs/${encodeURIComponent(labSlug)}/orcid`, {
                method: 'POST',
                body: JSON.stringify({ orcid: orcidPreview.orcid, works: batch, scan }),
              });
              if (!result.scan) throw new Error('The publication check could not be continued safely.');
              scan = result.scan;
              imported += result.imported;
              skipped += result.skipped.length;
              missingAuthors += result.missingAuthors;
              omittedUrls += result.omittedUrls;
              processed += batch.length;
              statusText = `Importing publications: ${processed} of ${ids.length} checked…`;
              renderStatus();
            }
          } catch (error) {
            importError = error.message;
          }
          statusText = `${imported} publication${imported === 1 ? '' : 's'} imported. ${skipped} duplicate${skipped === 1 ? '' : 's'} skipped.`;
          if (missingAuthors) statusText += ` ${missingAuthors} need author details.`;
          if (omittedUrls) statusText += ` ${omittedUrls} had an unusable link; please add it manually.`;
          if (imported) statusText += ' The website will update after the rebuild.';
          if (importError) {
            statusText += ` Import stopped after checking ${processed} of ${ids.length}: ${importError} The last batch may have saved; search again and retry the remaining entries.`;
          }
          statusIsError = Boolean(importError);
          try {
            try {
              await refresh();
            } catch {
              statusText += ' The editor could not reload; refresh this page before trying again.';
              statusIsError = true;
              orcidPreview = null;
            }
            selectedEntry = {};
            renderSection();
          } finally {
            orcidImporting = false;
            controls.forEach((control, index) => { control.disabled = previouslyDisabled[index]; });
          }
        });
        const orderForm = workspace.querySelector('#publication-order-form');
        if (orderForm) {
          const list = orderForm.querySelector('.publication-list');
          const originalIds = [...list.children].map((row) => row.dataset.publicationId);
          const updateOrder = () => {
            const rows = [...list.children];
            rows.forEach((row, index) => {
              row.querySelector('.publication-number').textContent = String(index + 1);
              row.querySelector('[data-publication-action="up"]').disabled = index === 0 || rows[index - 1].dataset.year !== row.dataset.year;
              row.querySelector('[data-publication-action="down"]').disabled = index === rows.length - 1 || rows[index + 1].dataset.year !== row.dataset.year;
            });
            const changed = rows.some((row, index) => row.dataset.publicationId !== originalIds[index]);
            orderForm.querySelector('.save-order').disabled = !changed;
            if (changed) dirtyForms.add(orderForm);
            else dirtyForms.delete(orderForm);
            dirty = dirtyForms.size > 0;
          };
          orderForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            if (orderForm.querySelector('.save-order').disabled || !discardOtherFormChanges(orderForm)
              || !confirm('Save this publication order and rebuild the public website?')) return;
            const ids = [...list.children].map((row) => row.dataset.publicationId);
            const controls = [...app.querySelectorAll('button, input, select, textarea')];
            const disabled = controls.map((control) => control.disabled);
            controls.forEach((control) => { control.disabled = true; });
            orcidImporting = true;
            statusText = 'Saving publication order…';
            statusIsError = false;
            renderStatus();
            try {
              const result = await request(`/api/labs/${encodeURIComponent(labSlug)}/publications/order`, {
                method: 'PUT', body: JSON.stringify({ ids, head: publicationHead }),
              });
              content.settings.publication_order = ids;
              publicationHead = result.head;
              selectedEntry = {};
              statusText = 'Publication order saved. The website will update after the rebuild.';
              renderSection();
            } catch (error) {
              statusText = error.message;
              statusIsError = true;
              renderStatus();
            } finally {
              orcidImporting = false;
              controls.forEach((control, index) => { control.disabled = disabled[index]; });
            }
          });
          let dragged = null;
          list.querySelectorAll('[draggable="true"]').forEach((row) => {
            row.addEventListener('dragstart', (event) => {
              dragged = row;
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', row.dataset.publicationId);
            });
            row.addEventListener('dragover', (event) => {
              if (dragged && dragged.dataset.year === row.dataset.year) event.preventDefault();
            });
            row.addEventListener('drop', (event) => {
              event.preventDefault();
              if (!dragged || dragged === row || dragged.dataset.year !== row.dataset.year) return;
              const rows = [...list.children];
              list.insertBefore(dragged, rows.indexOf(dragged) < rows.indexOf(row) ? row.nextSibling : row);
              dragged = null;
              updateOrder();
            });
            row.addEventListener('dragend', () => { dragged = null; });
          });
          orderForm.addEventListener('click', (event) => {
            const button = event.target.closest('[data-publication-action="up"], [data-publication-action="down"]');
            if (!button || button.disabled) return;
            const row = button.closest('[data-publication-id]');
            const neighbor = button.dataset.publicationAction === 'up' ? row.previousElementSibling : row.nextElementSibling;
            if (!neighbor || row.dataset.year !== neighbor.dataset.year) return;
            if (button.dataset.publicationAction === 'up') list.insertBefore(row, neighbor);
            else list.insertBefore(neighbor, row);
            updateOrder();
            button.focus();
          });
        }
        workspace.querySelectorAll('[data-publication-action="edit"], [data-publication-action="remove"]').forEach((button) => {
          button.addEventListener('click', async () => {
            const publication = content.publications.find((item) => item.id === button.dataset.id);
            if (!publication || !discardChanges()) return;
            if (button.dataset.publicationAction === 'edit') {
              selectedEntry = { id: publication.id, editing: true };
              statusText = '';
              renderSection();
              workspace.querySelector('#entry-form').scrollIntoView({ block: 'start' });
              workspace.querySelector('#entry-form input')?.focus({ preventScroll: true });
              return;
            }
            if (!confirm(`Permanently remove “${publication.title || publication.id}” from the website? This cannot be undone in the editor. The public website will rebuild.`)) return;
            statusText = 'Removing publication…';
            statusIsError = false;
            renderStatus();
            const controls = [...workspace.querySelectorAll('button, input, select, textarea')];
            const previouslyDisabled = controls.map((item) => item.disabled);
            controls.forEach((item) => { item.disabled = true; });
            try {
              const result = await request(`/api/labs/${encodeURIComponent(labSlug)}/publications/${encodeURIComponent(publication.id)}`, { method: 'DELETE' });
              if (result.previousHead === publicationHead) publicationHead = result.head;
              content.publications = content.publications.filter((item) => item.id !== publication.id);
              selectedEntry = {};
              statusText = 'Publication removed. The website will update after the rebuild.';
              statusIsError = false;
              renderSection();
            } catch (error) {
              statusText = error.message;
              statusIsError = true;
              renderStatus();
              controls.forEach((item, index) => { item.disabled = previouslyDisabled[index]; });
            }
          });
        });
      }

      if (section === 'people') {
        const changePeople = async (path, method, data, confirmation, onSuccess = () => {}, ownForm = null) => {
          if (!(ownForm ? discardOtherFormChanges(ownForm) : discardChanges()) || !confirm(confirmation)) return;
          statusText = 'Saving your change…';
          statusIsError = false;
          renderStatus();
          const buttons = [...workspace.querySelectorAll('button')];
          const previouslyDisabled = buttons.map((button) => button.disabled);
          buttons.forEach((button) => { button.disabled = true; });
          try {
            const result = await request(`/api/labs/${encodeURIComponent(labSlug)}/people${path}`, {
              method,
              ...(data ? { body: JSON.stringify(data) } : {}),
            });
            onSuccess(result);
            statusText = result.message || 'Your change was saved. The website will update after the rebuild.';
            try {
              await refresh();
              statusIsError = false;
            } catch {
              statusText = 'Your change was saved, but the editor could not reload. Refresh this page to see it.';
              statusIsError = true;
            }
            renderSection();
          } catch (error) {
            statusText = error.message;
            statusIsError = true;
            renderStatus();
            buttons.forEach((button, index) => { button.disabled = previouslyDisabled[index]; });
          }
        };
        const orderForm = workspace.querySelector('#people-order-form');
        const originalIds = sortedPeople().filter((person) => !person.removed && !person.alumni).map((person) => person.id);
        let draftIds = [...originalIds];
        const updateOrder = (list, ids) => {
          const members = new Set(ids);
          let nextIndex = 0;
          draftIds = draftIds.map((id) => members.has(id) ? ids[nextIndex++] : id);
          const rows = [...list.querySelectorAll('.people-row')];
          ids.forEach((id, index) => {
            const row = rows.find((item) => item.dataset.personId === id);
            list.append(row);
            row.querySelector('[data-person-action="up"]').disabled = index === 0;
            row.querySelector('[data-person-action="down"]').disabled = index === ids.length - 1;
          });
          const changed = draftIds.join('\0') !== originalIds.join('\0');
          orderForm.querySelector('.save-order').disabled = !changed;
          if (changed) dirtyForms.add(orderForm);
          else dirtyForms.delete(orderForm);
          dirty = dirtyForms.size > 0;
        };
        orderForm.addEventListener('submit', async (event) => {
          event.preventDefault();
          if (draftIds.join('\0') === originalIds.join('\0')) return;
          await changePeople('/order', 'PUT', { ids: draftIds }, 'Save this new order and rebuild the public website?', () => {}, orderForm);
        });
        workspace.querySelectorAll('[data-person-action]').forEach((button) => {
          button.addEventListener('click', async () => {
            const person = content.people.find((item) => item.id === button.dataset.id);
            if (!person) return;
            const action = button.dataset.personAction;
            if (action === 'edit') {
              if (!discardChanges()) return;
              selectedEntry = { id: person.id, editing: true };
              statusText = '';
              renderSection();
              workspace.querySelector('#entry-form').scrollIntoView({ block: 'start' });
              workspace.querySelector('#entry-form input')?.focus({ preventScroll: true });
            } else if (action === 'up' || action === 'down') {
              const list = button.closest('.people-list');
              const ids = [...list.querySelectorAll('.people-row')].map((row) => row.dataset.personId);
              const from = ids.indexOf(person.id);
              const to = from + (action === 'up' ? -1 : 1);
              if (from < 0 || to < 0 || to >= ids.length) return;
              [ids[from], ids[to]] = [ids[to], ids[from]];
              updateOrder(list, ids);
            } else if (action === 'delete') {
              await changePeople(`/${encodeURIComponent(person.id)}`, 'DELETE', null,
                `Permanently remove ${person.name} and their unshared uploaded photo from the website? This cannot be undone in the editor.`,
                (result) => {
                  if (selectedEntry.id === person.id) selectedEntry = {};
                  if (person.photo && !result.photoDeleted) {
                    result.message = 'The person was removed. Their photo was kept because it is shared or cannot be safely deleted.';
                  }
                });
            } else {
              if (!discardChanges()) return;
              const next = {
                ...person,
                removed: action === 'remove',
                alumni: action === 'alumni',
              };
              const actionText = action === 'remove' ? 'remove from the page' : action === 'alumni' ? 'move to alumni' : 'move to current members';
              await publish('PUT', 'people', person.id, next,
                `Confirm: ${actionText} ${person.name}? The public website will rebuild.`);
            }
          });
        });
        let draggedPerson = '';
        workspace.querySelectorAll('.people-row[draggable="true"]').forEach((row) => {
          row.addEventListener('dragstart', (event) => {
            draggedPerson = row.dataset.personId;
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', draggedPerson);
          });
          row.addEventListener('dragover', (event) => { event.preventDefault(); });
          row.addEventListener('drop', async (event) => {
            event.preventDefault();
            const list = row.closest('.people-list');
            const ids = [...list.querySelectorAll('.people-row')].map((item) => item.dataset.personId);
            const from = ids.indexOf(draggedPerson);
            const to = ids.indexOf(row.dataset.personId);
            draggedPerson = '';
            if (from < 0 || to < 0 || from === to) return;
            ids.splice(to, 0, ids.splice(from, 1)[0]);
            updateOrder(list, ids);
          });
          row.addEventListener('dragend', () => { draggedPerson = ''; });
        });
      }
      renderStatus();
    };

    workspace.innerHTML = '';
    renderSection();
  };

  const renderAdmin = async (session, statusMessage = '', facultyStatus = '') => {
    const overview = await request('/api/admin/overview');
    renderHeader('Website administration', `Signed in as ${session.user.email}`);
    const workspace = app.querySelector('#editor-workspace');
    const options = overview.faculty
      .filter((person) => person.type === 'managed')
      .map((person) => `<option value="${escapeHtml(person.slug)}">${escapeHtml(person.name)}</option>`)
      .join('');
    workspace.innerHTML = `
      <div class="editor-grid">
        <section class="editor-card">
          <h2>Add a faculty website</h2>
          <p class="muted">Create a starter lab site or link to an existing external website. The website updates after the next build.</p>
          <form id="faculty-form" class="form-stack">
            <label>Faculty name
              <input name="name" type="text" required maxlength="200">
            </label>
            <label>Research area (optional)
              <input name="area" type="text" maxlength="200">
            </label>
            <label>Short website address
              <input name="slug" type="text" required maxlength="80" pattern="[a-z0-9]+(-[a-z0-9]+)*">
              <small class="muted">Use lowercase letters, numbers, or hyphens. This follows ualbanychem.org/.</small>
            </label>
            <label>Website type
              <select name="type" required>
                <option value="">Choose a website type</option>
                <option value="managed">New managed lab website</option>
                <option value="redirect">Redirect to an external website</option>
              </select>
            </label>
            <label id="faculty-external" hidden>External website address
              <input name="url" type="url" maxlength="2048" placeholder="https://example.edu/" disabled>
            </label>
            <button type="submit">Add faculty website</button>
          </form>
          <p id="faculty-message" class="message" role="status" aria-live="polite"></p>
        </section>
        <section class="editor-card">
          <h2>Remove a faculty listing</h2>
          <p class="muted">Remove a name from the department homepage. Managed websites and their files remain public; editor assignments are kept.</p>
          <div class="account-list">
            ${overview.faculty.length ? overview.faculty.map((person) => `
              <div class="account-row">
                <div class="account-meta">
                  <strong>${escapeHtml(person.name)}</strong>
                  <span class="muted">${person.type === 'managed' ? 'Managed website' : person.type === 'redirect' ? 'External redirect' : 'Independent website'} · /${escapeHtml(person.slug)}/</span>
                </div>
                <button type="button" class="danger remove-faculty" data-slug="${escapeHtml(person.slug)}" data-name="${escapeHtml(person.name)}" data-type="${escapeHtml(person.type)}" aria-label="Remove ${escapeHtml(person.name)} listing">Remove listing</button>
              </div>`).join('') : '<p class="muted">There are no faculty listings.</p>'}
          </div>
          <p id="faculty-remove-message" class="message" role="status" aria-live="polite">${escapeHtml(facultyStatus)}</p>
        </section>
        <section class="editor-card">
          <h2>Add or update an editor</h2>
          <p class="muted">Editors sign in with a one-time code sent to their email. Assignments are managed here; faculty do not need GitHub accounts.</p>
          <form id="editor-form" class="form-stack">
            <label>Person’s email
              <input name="email" type="email" autocomplete="email" required maxlength="254">
            </label>
            <label>Access type
              <select name="role"><option value="editor">Edit one lab</option><option value="admin">Manage all labs and access</option></select>
            </label>
            <label id="lab-choice">Lab or faculty member
              <select name="labSlug">${options}</select>
            </label>
            <button type="submit">Save access</button>
          </form>
          <p id="admin-message" class="message" role="status" aria-live="polite">${escapeHtml(statusMessage)}</p>
        </section>
        <section class="editor-card">
          <h2>People with access</h2>
          <div class="account-list">
            ${overview.editors.length ? overview.editors.map((editor) => `
              <div class="account-row">
                <div class="account-meta">
                  <strong>${escapeHtml(editor.email)}</strong>
                  <span class="muted">${editor.role === 'admin' ? 'Administrator' : `Editor · ${escapeHtml(editor.lab_slug || '')}`}${editor.active ? '' : ' · Disabled'}</span>
                </div>
                <button type="button" class="danger revoke-access" data-email="${escapeHtml(editor.email)}" data-lab="${escapeHtml(editor.lab_slug || '')}">
                  ${editor.lab_slug ? 'Remove lab access' : 'Disable account'}
                </button>
              </div>`).join('') : '<p class="muted">No editor accounts have been added yet.</p>'}
          </div>
        </section>
        <section class="editor-card">
          <h2>External website redirects</h2>
          <p class="muted">Changes are published with the next website build. Redirects use a temporary 302 response so destinations can be changed safely.</p>
          <div class="redirect-list">
            ${overview.faculty.filter((person) => person.type === 'redirect').map((person) => `
              <form class="redirect-row" data-slug="${escapeHtml(person.slug)}">
                <label>${escapeHtml(person.name)}
                  <input name="url" type="url" required value="${escapeHtml(person.url || '')}" aria-label="Redirect destination for ${escapeHtml(person.name)}">
                </label>
                <button type="submit">Save redirect</button>
                <button type="button" class="secondary switch-managed" data-slug="${escapeHtml(person.slug)}" data-name="${escapeHtml(person.name)}">Switch to managed site</button>
              </form>`).join('') || '<p class="muted">There are no redirect entries yet.</p>'}
          </div>
        </section>
      </div>`;

    const facultyForm = workspace.querySelector('#faculty-form');
    const facultyName = facultyForm.querySelector('input[name="name"]');
    const facultySlug = facultyForm.querySelector('input[name="slug"]');
    const facultyType = facultyForm.querySelector('select[name="type"]');
    const externalInput = facultyForm.querySelector('input[name="url"]');
    let slugEdited = false;
    facultySlug.addEventListener('input', () => { slugEdited = true; });
    facultyName.addEventListener('input', () => {
      if (slugEdited) return;
      const surname = facultyName.value.trim().split(/\s+/).pop() || '';
      facultySlug.value = surname.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80).replace(/-+$/g, '');
    });
    facultyType.addEventListener('change', () => {
      const redirect = facultyType.value === 'redirect';
      workspace.querySelector('#faculty-external').hidden = !redirect;
      externalInput.required = redirect;
      externalInput.disabled = !redirect;
    });
    facultyForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const data = new FormData(facultyForm);
      const name = String(data.get('name')).trim();
      const slug = String(data.get('slug')).trim();
      const type = String(data.get('type'));
      const description = type === 'redirect' ? 'redirect to the external website' : 'publish a managed starter website';
      if (!confirm(`Add ${name} at ualbanychem.org/${slug}/ and ${description}? The website will rebuild.`)) return;
      const button = facultyForm.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        await request('/api/admin/faculty', {
          method: 'POST',
          body: JSON.stringify({ name, slug, type, area: data.get('area'), url: data.get('url') }),
        });
      } catch (error) {
        setMessage(workspace.querySelector('#faculty-message'), error.message, true);
        button.disabled = false;
        return;
      }
      try {
        await renderAdmin(session, 'Faculty website added. It will appear after the website rebuilds.');
      } catch {
        alert('Faculty website added, but the page could not refresh. Reload it to see the new entry.');
      }
    });

    workspace.querySelectorAll('.remove-faculty').forEach((button) => {
      button.addEventListener('click', async () => {
        const { slug, name, type } = button.dataset;
        const effect = type === 'managed'
          ? 'The managed website and its files will remain publicly accessible. Editors cannot use the editor while the lab is unlisted; their assignments are kept and could become active if it is restored.'
          : type === 'redirect'
            ? 'The redirect will stop after the rebuild. The external website will not be changed.'
            : 'The external website will not be changed.';
        if (!confirm(`Remove ${name} from the department homepage? ${effect} The website will rebuild.`)) return;
        button.disabled = true;
        try {
          await request('/api/admin/remove-faculty', {
            method: 'POST', body: JSON.stringify({ slug, name, type }),
          });
        } catch (error) {
          setMessage(workspace.querySelector('#faculty-remove-message'), error.message, true);
          button.disabled = false;
          return;
        }
        try {
          await renderAdmin(session, '', `${name} removed. The homepage will update after the website rebuilds.`);
        } catch {
          alert('The listing was removed, but the page could not refresh. Reload it to see the change.');
        }
      });
    });

    const editorForm = workspace.querySelector('#editor-form');
    const roleSelect = editorForm.querySelector('select[name="role"]');
    const labChoice = workspace.querySelector('#lab-choice');
    const message = workspace.querySelector('#admin-message');
    roleSelect.addEventListener('change', () => {
      labChoice.hidden = roleSelect.value === 'admin';
    });
    editorForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = editorForm.querySelector('button');
      button.disabled = true;
      const data = new FormData(editorForm);
      try {
        await request('/api/admin/editors', {
          method: 'POST',
          body: JSON.stringify({
            email: data.get('email'),
            role: data.get('role'),
            labSlug: data.get('labSlug'),
          }),
        });
        await renderAdmin(session, 'Access saved.');
      } catch (error) {
        setMessage(message, error.message, true);
        button.disabled = false;
      }
    });

    workspace.querySelectorAll('.revoke-access').forEach((button) => {
      button.addEventListener('click', async () => {
        const email = button.dataset.email;
        const labSlug = button.dataset.lab;
        const action = labSlug ? `remove ${email} from ${labSlug}` : `disable ${email}`;
        if (!confirm(`Are you sure you want to ${action}?`)) return;
        button.disabled = true;
        try {
          await request('/api/admin/revoke', {
            method: 'POST',
            body: JSON.stringify({ email, ...(labSlug ? { labSlug } : {}) }),
          });
          await renderAdmin(session);
        } catch (error) {
          setMessage(message, error.message, true);
          button.disabled = false;
        }
      });
    });

    workspace.querySelectorAll('.redirect-row').forEach((form) => {
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const button = form.querySelector('button');
        button.disabled = true;
        try {
          const result = await request('/api/admin/redirect', {
            method: 'POST',
            body: JSON.stringify({
              slug: form.dataset.slug,
              url: new FormData(form).get('url'),
            }),
          });
          await renderAdmin(session, 'Redirect saved. The public website will update after the site build completes.');
          const updatedMessage = app.querySelector('#admin-message');
          if (result.commitUrl) {
            const link = document.createElement('a');
            link.href = result.commitUrl;
            link.textContent = 'View saved change';
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            updatedMessage.append(' ', link);
          }
        } catch (error) {
          setMessage(app.querySelector('#admin-message'), error.message, true);
          button.disabled = false;
        }
      });
    });

    workspace.querySelectorAll('.switch-managed').forEach((button) => {
      button.addEventListener('click', async () => {
        if (!confirm(`Create a managed website for ${button.dataset.name}? The external redirect will stop when the website rebuilds. You can add editors afterward.`)) return;
        button.disabled = true;
        try {
          await request('/api/admin/managed-site', {
            method: 'POST',
            body: JSON.stringify({ slug: button.dataset.slug }),
          });
        } catch (error) {
          setMessage(app.querySelector('#admin-message'), error.message, true);
          button.disabled = false;
          return;
        }
        try {
          await renderAdmin(session, 'Managed site created. The redirect will stop after the website rebuilds; you can now add editors.');
        } catch {
          alert('Managed site created, but the page could not refresh. Reload it to add editors.');
        }
      });
    });
  };

  const loadWorkspace = async () => {
    try {
      const session = await request('/api/session');
      if (isAdminPage && session.user.role !== 'admin') {
        app.innerHTML = '<section class="panel"><h2>Administrator access only</h2><p>Your account can edit assigned lab sites, but not manage users or redirects.</p><button id="sign-out" type="button">Sign out</button></section>';
        app.querySelector('#sign-out').addEventListener('click', async () => {
          await request('/api/auth/logout', { method: 'POST' });
          renderSignIn();
        });
        return;
      }
      if (isAdminPage) await renderAdmin(session);
      else await renderLab(session);
    } catch (error) {
      if (error.message.includes('sign in')) {
        renderSignIn();
        return;
      }
      app.innerHTML = `<section class="panel"><h2>We couldn’t open the editor</h2><p class="message error">${escapeHtml(error.message)}</p><button id="try-again" type="button">Try again</button></section>`;
      app.querySelector('#try-again').addEventListener('click', loadWorkspace);
    }
  };

  loadWorkspace();
})();
