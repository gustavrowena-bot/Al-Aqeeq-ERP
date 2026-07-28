'use client';

import Script from 'next/script';

/**
 * Floor Ledger is a self-contained, vanilla-JS single-page app (no React
 * state, no components) that was originally shipped as one HTML file. It
 * renders itself into the three empty divs below by walking the DOM
 * directly (see public/scripts/floor-ledger-app.js), so this page's job is
 * just to provide that shell and load the scripts in order:
 *
 *   1. xlsx (SheetJS)      — reads/writes the Excel import/export files
 *   2. storage-shim.js     — localStorage-backed window.storage shim
 *   3. floor-ledger-app.js — the app itself (state, rendering, everything)
 */
export default function Page() {
  return (
    <>
      <div className="topbar">
        <div className="brand">
          <div className="mark">FL</div>
          <div>
            <h1>Floor Ledger</h1>
            <div className="sub">Inventory · Jobs · Assembly Sync</div>
          </div>
        </div>
        <div className="role-switch">
          <button id="btn-admin" className="active">
            Admin Console
          </button>
          <button id="btn-worker">Worker Floor</button>
        </div>
      </div>

      <div className="ticker-wrap hidden" id="ticker-wrap">
        <div className="ticker-label">⚠ LOW STOCK</div>
        <div className="ticker-track" id="ticker-track" />
      </div>

      <div className="layout" id="layout" />
      <div id="modal-root" />
      <div id="toast-root" />

      <Script
        src="https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js"
        strategy="afterInteractive"
      />
      <Script src="/scripts/storage-shim.js" strategy="afterInteractive" />
      <Script src="/scripts/floor-ledger-app.js" strategy="afterInteractive" />
    </>
  );
}
