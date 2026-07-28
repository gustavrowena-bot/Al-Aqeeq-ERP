/**
 * Floor Ledger runs on Claude.ai's artifact `window.storage` API in its
 * original form. This shim reimplements that same async get/set contract
 * on top of the browser's localStorage so the app persists data when run
 * as a standalone Next.js site.
 *
 * Swap this file out for a real backend (a database + API route, or a
 * hosted key/value store) if you need data shared across devices/users —
 * see the README for pointers.
 */
(function () {
  function safeParseExisting(key) {
    try {
      return localStorage.getItem(key);
    } catch (e) {
      console.error('storage-shim: localStorage read failed', e);
      return null;
    }
  }

  window.storage = {
    get: function (key, _shared) {
      return new Promise(function (resolve) {
        var raw = safeParseExisting(key);
        if (raw === null) {
          resolve(null);
          return;
        }
        resolve({ key: key, value: raw, shared: !!_shared });
      });
    },
    set: function (key, value, _shared) {
      return new Promise(function (resolve, reject) {
        try {
          localStorage.setItem(key, value);
          resolve({ key: key, value: value, shared: !!_shared });
        } catch (e) {
          console.error('storage-shim: localStorage write failed', e);
          reject(e);
        }
      });
    },
    delete: function (key, _shared) {
      return new Promise(function (resolve) {
        try {
          localStorage.removeItem(key);
          resolve({ key: key, deleted: true, shared: !!_shared });
        } catch (e) {
          resolve(null);
        }
      });
    },
  };
})();
