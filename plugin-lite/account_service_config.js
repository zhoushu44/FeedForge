// Set to the account service's exact origin before packaging for production.
// Leave empty to preserve the legacy plugin behaviour. Local testing: http://127.0.0.1:8015
// Plain HTTP over the internet is accepted ONLY for a bare IPv4 address (e.g.
// http://203.0.113.7:18457) so a self-hosted box can be used before a domain and
// certificate exist. Everything else must be HTTPS: over plain HTTP the login
// password and the session cookie travel in clear text.
globalThis.SoutuiAccountOrigin = 'https://st.86969678.xyz';

// Only an origin, never a credential, path, query, or fragment. Non-TLS is
// allowed only for loopback development or a literal IPv4 host. This is
// packaged config, not storage.
globalThis.soutuiAccountOrigin = function () {
  const configured = globalThis.SoutuiAccountOrigin;
  if (typeof configured !== 'string' || !configured || !/^https?:\/\/[^/?#\\\s]+\/?$/.test(configured)) return '';
  try {
    const url = new URL(configured);
    if (url.username || url.password || configured.includes('@')) return '';
    if (url.protocol === 'https:') return url.origin;
    if (url.protocol !== 'http:') return '';
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const bareIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname)
      && url.hostname.split('.').every(part => Number(part) <= 255);
    return loopback || bareIpv4 ? url.origin : '';
  } catch {}
  return '';
};
