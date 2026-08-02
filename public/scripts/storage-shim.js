/**
 * Floor Ledger runs on Claude.ai's artifact `window.storage` API in its
 * original form. This shim reimplements that same async get/set contract
 * on top of a real server-side API route (/api/storage, backed by a
 * database) so data is shared across every device and browser hitting this
 * deployment — not siloed per-browser the way localStorage was.
 */
(function () {
  function apiUrl(key) {
    return '/api/storage?key=' + encodeURIComponent(key);
  }

  window.storage = {
    get: function (key, _shared) {
      // IMPORTANT: only a real 404 resolves to null (meaning "genuinely
      // nothing saved yet" — expected on a brand-new database). Any other
      // failure (network blip, timeout, 500) throws instead of silently
      // resolving to null. Treating every failure as "no data" was the
      // actual cause of data appearing to randomly revert to demo values —
      // one transient failed request would make the app think the
      // database was empty, reseed demo data in memory, and then the next
      // save would write that demo data right over the real records.
      return fetch(apiUrl(key), { cache: 'no-store' }).then(function (res) {
        if (res.status === 404) return null;
        if (!res.ok) throw new Error('storage get failed: ' + res.status);
        return res.json();
      });
    },
    set: function (key, value, _shared) {
      return fetch('/api/storage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: key, value: value }),
        cache: 'no-store',
      })
        .then(function (res) {
          if (!res.ok) throw new Error('storage set failed: ' + res.status);
          return res.json();
        })
        .catch(function (e) {
          console.error('storage-shim: set failed', e);
          throw e;
        });
    },
    delete: function (key, _shared) {
      return fetch(apiUrl(key), { method: 'DELETE', cache: 'no-store' })
        .then(function (res) {
          if (!res.ok) throw new Error('storage delete failed: ' + res.status);
          return res.json();
        })
        .catch(function (e) {
          console.error('storage-shim: delete failed', e);
          return null;
        });
    },
  };
})();
