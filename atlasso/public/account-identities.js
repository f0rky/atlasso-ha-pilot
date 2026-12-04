/** Optional account settings, mounted only after the settings DOM exists. */
(function installAccountIdentities() {
  'use strict';
  const labels = Object.assign(Object.create(null), { home_assistant: 'Home Assistant', workos: 'WorkOS' });
  const mounts = new WeakMap();
  const ingressMessage = 'Home Assistant manages this sign-in. Sign out through Home Assistant. To link or unlink sign-ins, open your configured direct Atlasso URL, if your operator has enabled direct access.';
  const recentMessage = 'A recent direct sign-in is required. Use Sign in again, then retry this action.';
  function element(parent, tag, text) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    parent.appendChild(node);
    return node;
  }
  function button(parent, text, action) {
    const node = element(parent, 'button', text);
    node.type = 'button';
    node.className = 'btn btn-ghost';
    node.addEventListener('click', action);
    return node;
  }
  async function mount(root, { signOut } = {}) {
    const token = {};
    mounts.set(root, token);
    const current = () => root.isConnected && mounts.get(root) === token;
    const prefixed = Boolean(window.atlassoUrl.basePath);
    const signIn = () => {
      if (current() && !prefixed) window.location.assign(window.atlassoUrl('/auth/login?returnTo=/settings.html'));
    };
    if (signOut) signOut.hidden = prefixed;
    root.hidden = true;
    try {
      const data = await window.atlasso.api.get('/api/account/identities', { redirectOnUnauthorized: false });
      if (!current()) return;
      const caps = data?.capabilities;
      if (!caps || !Array.isArray(data.identities)) return;
      root.replaceChildren();
      root.hidden = false;
      element(root, 'h3', 'Linked sign-ins');
      const ingress = caps.authProvider === 'home_assistant_ingress' || Boolean(window.atlassoUrl.basePath);
      if (signOut) signOut.hidden = ingress;
      for (const identity of data.identities) {
        element(root, 'p', labels[identity?.provider] || 'Other sign-in provider');
      }
      if (ingress) {
        element(root, 'p', ingressMessage);
        return;
      }
      if (caps.canLink !== true || caps.directOnly !== true) return;
      element(root, 'p', 'Linking and unlinking require a direct sign-in within the last 5 minutes. Linking requires proving ownership of the other sign-in; matching email addresses never link accounts automatically.');
      const status = element(root, 'p');
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      let busy = false;
      const controls = [];
      const identityCount = new Set(data.identities.filter(identity => identity && typeof identity.id === 'string' && identity.id && typeof identity.provider === 'string').map(identity => identity.id)).size;
      async function action(kind, work) {
        if (busy || !current()) return;
        busy = true;
        controls.forEach(node => { node.disabled = true; });
        status.textContent = 'Working…';
        try { await work(); }
        catch (error) {
          if (current()) status.textContent = error.status === 401 ? recentMessage : `Unable to ${kind} this sign-in. Please try again.`;
          busy = false;
          controls.forEach(node => { node.disabled = false; });
        }
      }
      controls.push(button(root, 'Sign in again', signIn));
      if (identityCount < 2) element(root, 'p', 'You cannot unlink your last sign-in.');
      for (const identity of data.identities) {
        if (!identity || !['home_assistant', 'workos'].includes(identity.provider) || typeof identity.id !== 'string' || !identity.id) continue;
        const unlink = button(root, 'Unlink ' + labels[identity.provider], () => {
          if (!current() || busy || identityCount < 2 || !window.confirm(`Unlink ${labels[identity.provider]}? You will need to sign in again using a remaining sign-in.`)) return;
          return action('unlink', async () => {
            const result = await window.atlasso.api.post(`/api/account/identities/${encodeURIComponent(identity.id)}/unlink`, {}, { redirectOnUnauthorized: false });
            if (result?.reauthenticate !== true) throw new Error('Missing unlink receipt');
            signIn();
          });
        });
        unlink.disabled = identityCount < 2;
        if (!unlink.disabled) controls.push(unlink);
      }
      for (const provider of ['home_assistant', 'workos']) {
        if (Array.isArray(caps.providers) && caps.providers.includes(provider) && !data.identities.some(identity => identity?.provider === provider)) {
          controls.push(button(root, 'Link ' + labels[provider], () => action('link', async () => {
            const result = await window.atlasso.api.post('/api/account/link', { provider }, { redirectOnUnauthorized: false });
            const value = result?.url;
            if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) throw new Error('Unsafe OAuth URL');
            const url = new URL(value);
            if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Unsafe OAuth URL');
            if (current()) window.location.assign(url.href);
          })));
        }
      }
    } catch (error) {
      if (!current() || (error.status === 404 && !prefixed)) return;
      root.replaceChildren();
      root.hidden = false;
      element(root, 'p', prefixed ? ingressMessage : error.status === 401 ? recentMessage : 'Linked sign-ins are unavailable. Please reload settings to try again.');
      if (!prefixed && error.status === 401) button(root, 'Sign in again', signIn);
    }
  }
  window.atlassoAccountIdentities = { mount };
})();
