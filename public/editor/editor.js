(() => {
  const apiOrigin = ['localhost', '127.0.0.1'].includes(location.hostname)
    ? 'http://localhost:8787'
    : 'https://auth.ualbanychem.org';
  const isAdminPage = document.body.dataset.editorAdmin === 'true';
  const slugMatch = location.pathname.match(/^\/([a-z0-9]+(?:-[a-z0-9]+)*)\/admin\/?$/);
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

  const renderHeader = (title, subtitle, link = '/') => {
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
      try {
        await request('/api/auth/logout', { method: 'POST' });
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

    const result = await request(`/api/labs/${encodeURIComponent(labSlug)}`);
    const content = result.content;
    const siteName = content.settings.group_name || content.faculty.name;
    renderHeader(`${siteName} editor`, `Signed in as ${session.user.email}`, `/${labSlug}/`);
    const workspace = app.querySelector('#editor-workspace');
    const counts = [
      ['People', content.people.length],
      ['Research topics', content.research.length],
      ['Publications', content.publications.length],
      ['News posts', content.news.length],
      ['Uploaded images', content.uploads.length],
    ];
    workspace.innerHTML = `
      <section class="editor-card">
        <h2>Welcome to your lab website</h2>
        <p>This secure editor is connected to <strong>${escapeHtml(siteName)}</strong>. Your account can edit only labs assigned by an administrator.</p>
        <p class="status-line">Your account is ready. The guided page and content editing tools are the next implementation step.</p>
        <div class="button-row">
          <a href="/${escapeHtml(labSlug)}/" target="_blank" rel="noopener noreferrer">Open the current website</a>
        </div>
      </section>
      <section class="editor-card">
        <h2>Website overview</h2>
        <p><strong>Template:</strong> ${escapeHtml(content.settings.theme || 'Default')}</p>
        <p><strong>Pages:</strong> ${content.pages.length}</p>
        <ul>${counts.map(([label, count]) => `<li>${escapeHtml(label)}: ${Number(count)}</li>`).join('')}</ul>
      </section>`;
  };

  const renderAdmin = async (session, statusMessage = '') => {
    const overview = await request('/api/admin/overview');
    renderHeader('Website administration', `Signed in as ${session.user.email}`);
    const workspace = app.querySelector('#editor-workspace');
    const options = overview.faculty
      .map((person) => `<option value="${escapeHtml(person.slug)}">${escapeHtml(person.name)} — ${escapeHtml(person.type)}</option>`)
      .join('');
    workspace.innerHTML = `
      <div class="editor-grid">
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
              </form>`).join('') || '<p class="muted">There are no redirect entries yet.</p>'}
          </div>
        </section>
      </div>`;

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
