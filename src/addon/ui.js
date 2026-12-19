/**
 * Renders the /configure web UI using the ui-ux-pro-max Dark Mode (OLED) design system
 * and Stremio's official device-linking flow (https://link.stremio.com/api/v2):
 * - Zero password inputs on our site: users approve on official stremio.com
 * - Automatically polls for approval, encrypts the manifest URL, and launches Stremio
 * - Manual AuthKey fallback tucked cleanly inside a collapsible section
 */
export function renderConfigurePage({
  hasServerTmdbKey = false,
  encryptionEnabled = false,
  initialPrefs = null,
} = {}) {
  const bootData = JSON.stringify({
    hasServerTmdbKey,
    encryptionEnabled,
    initialPrefs,
  }).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>TasteMatch for Stremio</title>
  <link rel="icon" type="image/png" href="/logo.png" />
  <style>
    /* === ui-ux-pro-max Semantic Tokens (Dark Mode OLED + Cinema Play Red) === */
    :root {
      --color-primary: #0F0F23;
      --color-on-primary: #FFFFFF;
      --color-secondary: #1E1B4B;
      --color-on-secondary: #FFFFFF;
      --color-accent: #E11D48;
      --color-accent-hover: #BE123C;
      --color-on-accent: #FFFFFF;
      --color-background: #000000;
      --color-foreground: #F8FAFC;
      --color-card: #0C0C0D;
      --color-card-foreground: #F8FAFC;
      --color-muted: #181818;
      --color-muted-hover: #222226;
      --color-muted-foreground: #94A3B8;
      --color-border-subtle: rgba(255, 255, 255, 0.11);
      --color-border-accent: #312E81;
      --color-destructive: #EF4444;
      --color-success: #22C55E;
      --color-ring: #FFFFFF;
      --font-heading: "Inter", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --font-body: "Inter", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --radius-sm: 8px;
      --radius-md: 12px;
      --radius-lg: 16px;
    }

    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; color-scheme: dark; }

    body {
      margin: 0;
      background: var(--color-background);
      color: var(--color-foreground);
      font-family: var(--font-body);
      font-size: 16px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      overflow-x: hidden;
    }

    :focus-visible {
      outline: 2px solid var(--color-ring);
      outline-offset: 2px;
    }

    a { color: inherit; }

    .skip-link {
      position: absolute;
      left: 16px;
      top: -64px;
      z-index: 100;
      padding: 10px 16px;
      border-radius: var(--radius-sm);
      background: var(--color-foreground);
      color: var(--color-background);
      font-weight: 600;
      text-decoration: none;
    }
    .skip-link:focus { top: 12px; }

    /* Sticky Top Navigation */
    .nav {
      position: sticky;
      top: 0;
      z-index: 30;
      background: rgba(0, 0, 0, 0.88);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--color-border-subtle);
    }
    .nav-inner {
      max-width: 1120px;
      margin: 0 auto;
      padding: 12px 20px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      text-decoration: none;
      font-weight: 700;
      font-size: 16px;
      letter-spacing: -0.02em;
      min-height: 44px;
    }
    .brand-icon {
      width: 30px;
      height: 30px;
      border-radius: 8px;
      background: var(--color-accent);
      color: var(--color-on-accent);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .nav-actions {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .nav-link {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-height: 44px;
      padding: 0 14px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--color-border-subtle);
      background: var(--color-card);
      color: var(--color-foreground);
      font-size: 14px;
      font-weight: 500;
      text-decoration: none;
      cursor: pointer;
      transition: background 180ms ease, border-color 180ms ease;
    }
    .nav-link:hover {
      background: var(--color-muted);
      border-color: rgba(255, 255, 255, 0.24);
    }

    /* Main Container */
    .container {
      max-width: 1120px;
      margin: 0 auto;
      padding: 40px 20px 80px;
    }

    /* Hero */
    .hero {
      max-width: 720px;
      margin-bottom: 28px;
    }
    .hero-eyebrow {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      font-weight: 600;
      color: var(--color-muted-foreground);
      letter-spacing: 0.04em;
      text-transform: uppercase;
      margin-bottom: 12px;
    }
    .eyebrow-dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: var(--color-accent);
      flex-shrink: 0;
    }
    .hero h1 {
      margin: 0 0 12px;
      font-family: var(--font-heading);
      font-size: clamp(32px, 5vw, 48px);
      font-weight: 700;
      line-height: 1.1;
      letter-spacing: -0.03em;
      color: var(--color-foreground);
      text-wrap: balance;
    }
    .hero p {
      margin: 0;
      font-size: 17px;
      line-height: 1.55;
      color: var(--color-muted-foreground);
      max-width: 600px;
    }

    /* Value Prop Strip */
    .proof-strip {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 28px;
    }
    .proof-item {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      padding: 16px;
      border-radius: var(--radius-md);
      background: var(--color-card);
      border: 1px solid var(--color-border-subtle);
    }
    .proof-icon {
      width: 34px;
      height: 34px;
      border-radius: 8px;
      background: var(--color-primary);
      border: 1px solid var(--color-border-accent);
      color: var(--color-foreground);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      margin-top: 2px;
    }
    .proof-title {
      font-size: 14px;
      font-weight: 600;
      color: var(--color-foreground);
      margin: 0 0 2px;
    }
    .proof-desc {
      font-size: 13px;
      color: var(--color-muted-foreground);
      margin: 0;
      line-height: 1.45;
    }

    /* Two-column Workspace */
    .grid-main {
      display: grid;
      grid-template-columns: minmax(0, 1.25fr) minmax(0, 0.85fr);
      gap: 24px;
      align-items: start;
    }

    /* Cards */
    .card {
      background: var(--color-card);
      border: 1px solid var(--color-border-subtle);
      border-radius: var(--radius-lg);
      padding: 24px;
    }
    .card + .card { margin-top: 20px; }
    .card-header { margin-bottom: 20px; }
    .card-title {
      margin: 0 0 6px;
      font-size: 20px;
      font-weight: 600;
      letter-spacing: -0.02em;
      color: var(--color-card-foreground);
    }
    .card-subtitle {
      margin: 0;
      font-size: 14px;
      color: var(--color-muted-foreground);
    }

    /* Alerts */
    .alert {
      display: none;
      padding: 14px 16px;
      border-radius: var(--radius-sm);
      margin-bottom: 18px;
      font-size: 14px;
    }
    .alert.visible { display: flex; align-items: center; gap: 10px; }
    .alert-error {
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(239, 68, 68, 0.45);
      color: #FECACA;
    }
    .alert-success {
      background: rgba(34, 197, 94, 0.12);
      border: 1px solid rgba(34, 197, 94, 0.4);
      color: #BBF7D0;
    }
    .alert-info {
      background: rgba(49, 46, 129, 0.28);
      border: 1px solid var(--color-border-accent);
      color: #E2E8F0;
    }

    /* Active Stremio Link Pairing Box */
    .link-panel {
      margin-top: 18px;
      padding: 20px;
      border-radius: var(--radius-md);
      background: var(--color-background);
      border: 1px solid var(--color-border-accent);
      display: grid;
      grid-template-columns: 128px minmax(0, 1fr);
      gap: 20px;
      align-items: center;
    }
    .qr-wrap {
      width: 128px;
      height: 128px;
      padding: 8px;
      border-radius: var(--radius-sm);
      background: #FFFFFF;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .qr-wrap img {
      width: 100%;
      height: 100%;
      display: block;
      object-fit: contain;
    }
    .link-code-label {
      font-size: 12px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--color-muted-foreground);
      margin: 0 0 4px;
    }
    .link-code {
      font-family: var(--font-mono);
      font-size: 28px;
      font-weight: 600;
      letter-spacing: 0.18em;
      color: var(--color-foreground);
      margin: 0 0 8px;
    }
    .link-wait {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 13.5px;
      color: var(--color-muted-foreground);
      margin: 0 0 12px;
    }

    /* Buttons */
    .btn-group {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 9px;
      min-height: 48px;
      padding: 0 22px;
      border-radius: var(--radius-sm);
      border: 1px solid transparent;
      font-family: inherit;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
      transition: background 180ms ease, border-color 180ms ease, transform 120ms ease, opacity 180ms ease;
    }
    .btn-sm {
      min-height: 44px;
      padding: 0 16px;
      font-size: 14px;
    }
    .btn:active:not(:disabled) { transform: scale(0.98); }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-accent {
      background: var(--color-accent);
      color: var(--color-on-accent);
    }
    .btn-accent:hover:not(:disabled) { background: var(--color-accent-hover); }
    .btn-secondary {
      background: var(--color-muted);
      color: var(--color-foreground);
      border-color: var(--color-border-subtle);
    }
    .btn-secondary:hover:not(:disabled) {
      background: var(--color-muted-hover);
      border-color: rgba(255, 255, 255, 0.24);
    }
    .btn-outline {
      background: transparent;
      color: var(--color-foreground);
      border-color: var(--color-border-subtle);
    }
    .btn-outline:hover:not(:disabled) {
      background: var(--color-muted);
      border-color: rgba(255, 255, 255, 0.24);
    }

    .spinner {
      width: 15px;
      height: 15px;
      border: 2px solid rgba(255, 255, 255, 0.28);
      border-top-color: #FFFFFF;
      border-radius: 999px;
      animation: spin 700ms linear infinite;
      flex-shrink: 0;
    }
    @keyframes spin { to { transform: rotate(360deg); } }

    /* Form Fields */
    .field-row {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
    }
    .field { margin-bottom: 16px; }
    .field label {
      display: block;
      font-size: 14px;
      font-weight: 600;
      color: var(--color-foreground);
      margin-bottom: 6px;
    }
    .field input {
      width: 100%;
      min-height: 46px;
      padding: 10px 14px;
      border-radius: var(--radius-sm);
      border: 1px solid rgba(255, 255, 255, 0.18);
      background: var(--color-background);
      color: var(--color-foreground);
      font-family: inherit;
      font-size: 16px;
      transition: border-color 150ms ease;
    }
    .field input.mono {
      font-family: var(--font-mono);
      font-size: 14px;
    }
    .field input:hover { border-color: rgba(255, 255, 255, 0.32); }
    .field input:focus { border-color: var(--color-foreground); }
    .field-hint {
      margin: 6px 0 0;
      font-size: 13px;
      color: var(--color-muted-foreground);
    }
    .text-link {
      color: var(--color-foreground);
      font-weight: 600;
      text-decoration: underline;
      text-decoration-color: var(--color-accent);
      text-underline-offset: 3px;
    }

    /* Connected Account Badge */
    .connected-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 14px;
      border-radius: var(--radius-sm);
      background: rgba(34, 197, 94, 0.1);
      border: 1px solid rgba(34, 197, 94, 0.35);
      margin-bottom: 16px;
      font-size: 14px;
      color: #BBF7D0;
    }
    .connected-left {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-weight: 600;
    }

    /* Progressive Disclosure */
    details.drawer {
      margin-top: 18px;
      padding-top: 14px;
      border-top: 1px solid var(--color-border-subtle);
    }
    details.drawer summary {
      display: flex;
      align-items: center;
      justify-content: space-between;
      min-height: 44px;
      cursor: pointer;
      font-size: 14px;
      font-weight: 600;
      color: var(--color-muted-foreground);
      list-style: none;
      user-select: none;
      transition: color 150ms ease;
    }
    details.drawer summary::-webkit-details-marker { display: none; }
    details.drawer summary:hover { color: var(--color-foreground); }
    details.drawer[open] summary .chev { transform: rotate(180deg); }
    .chev { transition: transform 200ms ease; }
    .adv-section {
      margin-top: 16px;
      padding-top: 16px;
      border-top: 1px solid var(--color-border-subtle);
    }
    .adv-section:first-of-type {
      margin-top: 10px;
      padding-top: 0;
      border-top: none;
    }

    .toggle-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
      margin: 12px 0 16px;
    }
    .toggle-item {
      display: flex;
      align-items: center;
      gap: 10px;
      min-height: 44px;
      padding: 8px 12px;
      border-radius: var(--radius-sm);
      background: var(--color-background);
      border: 1px solid var(--color-border-subtle);
      cursor: pointer;
      font-size: 14px;
      color: var(--color-foreground);
    }
    .toggle-item:hover { border-color: rgba(255, 255, 255, 0.24); }
    .toggle-item input {
      width: 18px;
      height: 18px;
      accent-color: var(--color-accent);
      cursor: pointer;
      flex-shrink: 0;
    }

    /* Manifest Output Box */
    .url-box {
      padding: 12px 14px;
      border-radius: var(--radius-sm);
      background: var(--color-background);
      border: 1px solid var(--color-border-subtle);
      font-family: var(--font-mono);
      font-size: 12.5px;
      color: #E2E8F0;
      word-break: break-all;
      margin: 12px 0 16px;
    }

    /* Right Sidebar */
    .info-list {
      list-style: none;
      padding: 0;
      margin: 0;
      display: grid;
      gap: 16px;
    }
    .info-list li {
      padding-bottom: 16px;
      border-bottom: 1px solid var(--color-border-subtle);
    }
    .info-list li:last-child { padding-bottom: 0; border-bottom: none; }
    .info-heading {
      font-size: 14px;
      font-weight: 600;
      color: var(--color-foreground);
      margin: 0 0 4px;
    }
    .info-text {
      font-size: 13.5px;
      color: var(--color-muted-foreground);
      margin: 0;
      line-height: 1.5;
    }
    .info-text code {
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--color-foreground);
    }

    /* Preview Tags & Poster Grid */
    .tag-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 18px;
    }
    .tag {
      display: inline-flex;
      align-items: center;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 500;
      background: var(--color-muted);
      border: 1px solid var(--color-border-subtle);
      color: var(--color-foreground);
      white-space: nowrap;
    }
    .tag-creator {
      background: rgba(225, 29, 72, 0.14);
      border-color: rgba(225, 29, 72, 0.4);
      color: #FDA4AF;
    }
    .tag-theme {
      background: var(--color-primary);
      border-color: var(--color-border-accent);
      color: #C7D2FE;
    }
    .tag-studio {
      background: rgba(16, 185, 129, 0.12);
      border-color: rgba(16, 185, 129, 0.36);
      color: #A7F3D0;
    }
    .section-label {
      font-size: 13px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--color-muted-foreground);
      margin: 0 0 10px;
    }
    .poster-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
      gap: 10px;
      margin-bottom: 20px;
    }
    .poster-grid:last-child { margin-bottom: 0; }
    .poster-card {
      background: var(--color-background);
      border: 1px solid var(--color-border-subtle);
      border-radius: var(--radius-sm);
      overflow: hidden;
    }
    .poster-frame {
      width: 100%;
      aspect-ratio: 2 / 3;
      background: var(--color-muted);
      overflow: hidden;
    }
    .poster-frame img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .poster-meta { padding: 7px 8px; }
    .poster-name {
      font-size: 12px;
      font-weight: 600;
      color: var(--color-foreground);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .poster-sub {
      display: flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      color: var(--color-muted-foreground);
      margin-top: 2px;
    }

    /* Calculation Breakdown Inspector */
    .calc-formula {
      padding: 10px 12px;
      border-radius: var(--radius-sm);
      background: var(--color-background);
      border: 1px solid var(--color-border-subtle);
      font-family: var(--font-mono);
      font-size: 11.5px;
      color: #CBD5E1;
      line-height: 1.5;
      margin: 10px 0 16px;
      overflow-x: auto;
    }
    .calc-block { margin-bottom: 18px; }
    .calc-block:last-child { margin-bottom: 0; }
    .bar-list { display: grid; gap: 8px; }
    .bar-row {
      display: grid;
      grid-template-columns: 110px minmax(0, 1fr) 40px;
      gap: 10px;
      align-items: center;
      font-size: 12.5px;
    }
    .bar-name {
      color: var(--color-foreground);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .bar-track {
      height: 7px;
      border-radius: 999px;
      background: var(--color-muted);
      overflow: hidden;
    }
    .bar-fill {
      height: 100%;
      border-radius: 999px;
      background: var(--color-accent);
    }
    .bar-fill-neg { background: var(--color-destructive); }
    .bar-pct {
      font-family: var(--font-mono);
      font-size: 11.5px;
      color: var(--color-muted-foreground);
      text-align: right;
    }
    .seed-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }
    .seed-table th, .seed-table td {
      padding: 7px 6px;
      border-bottom: 1px solid var(--color-border-subtle);
      text-align: left;
    }
    .seed-table th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--color-muted-foreground);
    }
    .seed-table td.num, .seed-table th.num {
      text-align: right;
      font-family: var(--font-mono);
      font-size: 12px;
    }
    .pick-math-list { display: grid; gap: 10px; }
    .pick-math-card {
      padding: 11px 12px;
      border-radius: var(--radius-sm);
      background: var(--color-background);
      border: 1px solid var(--color-border-subtle);
    }
    .pick-math-head {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 5px;
    }
    .pick-math-title {
      font-size: 13.5px;
      font-weight: 600;
      color: var(--color-foreground);
    }
    .pick-math-score {
      font-family: var(--font-mono);
      font-size: 12.5px;
      font-weight: 600;
      color: #FDA4AF;
      white-space: nowrap;
    }
    .pick-math-meta {
      font-size: 12px;
      color: var(--color-muted-foreground);
      margin-bottom: 6px;
    }
    .pick-math-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      font-family: var(--font-mono);
      font-size: 11px;
      color: #CBD5E1;
    }
    .math-chip {
      padding: 2px 7px;
      border-radius: 6px;
      background: var(--color-muted);
      border: 1px solid var(--color-border-subtle);
    }
    .math-chip-ml {
      background: rgba(225, 29, 72, 0.14);
      border-color: rgba(225, 29, 72, 0.38);
      color: #FDA4AF;
    }
    .ml-summary-note {
      margin: 0 0 10px;
      font-size: 12.5px;
      color: var(--color-muted-foreground);
    }
    .ml-cluster-list {
      display: grid;
      gap: 8px;
    }
    .ml-cluster-row {
      display: grid;
      grid-template-columns: 44px minmax(0, 1fr);
      gap: 10px;
      align-items: center;
      padding: 8px 10px;
      border-radius: var(--radius-sm);
      background: var(--color-background);
      border: 1px solid var(--color-border-subtle);
      font-size: 12.5px;
    }
    .ml-cluster-pct {
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 600;
      color: #FDA4AF;
      text-align: right;
    }
    .ml-cluster-seeds {
      color: var(--color-foreground);
      line-height: 1.4;
      overflow-wrap: anywhere;
    }

    .reveal { animation: fadeUp 320ms cubic-bezier(0.16, 1, 0.3, 1) both; }
    @keyframes fadeUp {
      from { opacity: 0; transform: translateY(10px); }
      to { opacity: 1; transform: translateY(0); }
    }

    .hidden { display: none !important; }

    @media (max-width: 920px) {
      .grid-main { grid-template-columns: 1fr; }
      .proof-strip { grid-template-columns: 1fr; }
    }
    @media (max-width: 600px) {
      .container { padding: 28px 16px 64px; }
      .card { padding: 20px 16px; }
      .field-row, .toggle-grid { grid-template-columns: 1fr; }
      .link-panel { grid-template-columns: 1fr; text-align: center; justify-items: center; }
      .btn-group .btn { width: 100%; }
    }
    @media (prefers-reduced-motion: reduce) {
      html { scroll-behavior: auto; }
      *, *::before, *::after {
        animation-duration: 0.01ms !important;
        animation-iteration-count: 1 !important;
        transition-duration: 0.01ms !important;
      }
    }
  </style>
</head>
<body>
  <a href="#setup-card" class="skip-link">Skip to setup</a>

  <header class="nav">
    <div class="nav-inner">
      <a class="brand" href="/configure">
        <span class="brand-icon" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <path d="M8 5.14v14l11-7-11-7Z"/>
          </svg>
        </span>
        <span>TasteMatch</span>
      </a>
      <nav class="nav-actions" aria-label="Header navigation">
        <a class="nav-link" href="https://github.com/lilmad1/stremio-recommender" target="_blank" rel="noreferrer">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.19-3.08-.12-.29-.52-1.46.11-3.04 0 0 .97-.31 3.18 1.18a11.06 11.06 0 0 1 5.79 0c2.21-1.49 3.18-1.18 3.18-1.18.63 1.58.23 2.75.11 3.04.74.8 1.19 1.83 1.19 3.08 0 4.41-2.69 5.39-5.25 5.67.41.36.78 1.06.78 2.14 0 1.55-.01 2.8-.01 3.18 0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"/>
          </svg>
          <span>Source Code</span>
        </a>
      </nav>
    </div>
  </header>

  <main class="container">
    <section class="hero">
      <div class="hero-eyebrow">
        <span class="eyebrow-dot" aria-hidden="true"></span>
        <span>Stremio Catalog Addon</span>
      </div>
      <h1>Recommendations built from your Stremio watch history.</h1>
      <p>
        Sign in on official Stremio to link your watch history, then get sent straight to Stremio to install. Syncs automatically to your PC, laptop, and TV.
      </p>
    </section>

    <section class="proof-strip" aria-label="Security highlights">
      <div class="proof-item">
        <span class="proof-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/>
            <path d="m9 12 2 2 4-4"/>
          </svg>
        </span>
        <div>
          <h2 class="proof-title">Official Stremio sign-in</h2>
          <p class="proof-desc">Approves directly on link.stremio.com. You never type your password on this site.</p>
        </div>
      </div>
      <div class="proof-item">
        <span class="proof-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/>
            <path d="M7 11V7a5 5 0 0 1 10 0v4"/>
          </svg>
        </span>
        <div>
          <h2 class="proof-title" id="encProofTitle">AES-256-GCM encrypted link</h2>
          <p class="proof-desc">Your session key stays encrypted inside your own Stremio addon URL, never in a database.</p>
        </div>
      </div>
      <div class="proof-item">
        <span class="proof-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2" y="3" width="20" height="14" rx="2"/>
            <path d="M8 21h8M12 17v4"/>
          </svg>
        </span>
        <div>
          <h2 class="proof-title">Syncs to every device</h2>
          <p class="proof-desc">Install once on desktop, phone, or Stremio Web and your rows appear on your TV too.</p>
        </div>
      </div>
    </section>

    <div class="grid-main">
      <!-- Left Column: One-Click Stremio Link Setup -->
      <div>
        <section class="card" id="setup-card" aria-labelledby="setup-heading">
          <div class="card-header">
            <h2 class="card-title" id="setup-heading">Sign in with Stremio &amp; Install</h2>
            <p class="card-subtitle">Click below to approve on official <code>link.stremio.com</code>. As soon as you approve, Stremio opens automatically.</p>
          </div>

          <div id="statusBanner" class="alert" role="alert" aria-live="polite" tabindex="-1"></div>

          <!-- Connected state (shown once approved) -->
          <div id="connectedBar" class="connected-bar hidden">
            <span class="connected-left">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/>
                <path d="m9 11 3 3L22 4"/>
              </svg>
              <span>Stremio account linked</span>
            </span>
            <button type="button" class="btn btn-outline btn-sm" id="switchAccountBtn" style="min-height:36px">Switch account</button>
          </div>

          <!-- Required TMDB key only if host didn't set TMDB_API_KEY -->
          <div id="tmdbRequiredWrap" class="hidden">
            <div class="field">
              <label for="tmdbKeyRequired">TMDB API Key</label>
              <input type="password" class="mono" id="tmdbKeyRequired" placeholder="Paste TMDB v3 key or v4 Read Access Token" autocomplete="off" spellcheck="false" />
              <p class="field-hint">
                Get a free key at <a class="text-link" href="https://www.themoviedb.org/settings/api" target="_blank" rel="noreferrer">themoviedb.org/settings/api</a>.
              </p>
            </div>
          </div>

          <!-- Primary Action Buttons -->
          <div class="btn-group" id="primaryActions">
            <button type="button" class="btn btn-accent" id="linkAppBtn">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M8 5.14v14l11-7-11-7Z"/>
              </svg>
              <span>Sign in with Stremio &amp; Install</span>
            </button>
            <button type="button" class="btn btn-secondary" id="linkWebBtn">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="10"/>
                <path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z"/>
              </svg>
              <span>Install in Stremio Web</span>
            </button>
            <button type="button" class="btn btn-outline hidden" id="previewBtn">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/>
                <circle cx="12" cy="12" r="3"/>
              </svg>
              <span>Preview Picks</span>
            </button>
          </div>

          <!-- Live Stremio Link Pairing Panel (shown while waiting for user to click Link on stremio.com) -->
          <div id="linkPanel" class="link-panel reveal hidden" aria-live="polite">
            <div class="qr-wrap">
              <img id="linkQrImg" src="" alt="QR code to link Stremio account" />
            </div>
            <div>
              <p class="link-code-label">Official Stremio Link Code</p>
              <p class="link-code" id="linkCodeText">----</p>
              <p class="link-wait">
                <span class="spinner" aria-hidden="true"></span>
                <span>Waiting for you to click <strong>Link</strong> on Stremio...</span>
              </p>
              <div class="btn-group">
                <a class="btn btn-accent btn-sm" id="openLinkBtn" href="#" target="_blank" rel="noreferrer">Open link.stremio.com</a>
                <button type="button" class="btn btn-outline btn-sm" id="cancelLinkBtn">Cancel</button>
              </div>
            </div>
          </div>

          <!-- Single Unified Advanced Drawer (Customize, Letterboxd, Custom TMDB, Manual AuthKey) -->
          <details class="drawer" id="advancedDetails">
            <summary>
              <span>Advanced</span>
              <svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m6 9 6 6 6-6"/>
              </svg>
            </summary>

            <div class="adv-section">
              <p class="section-label" style="margin-bottom:8px">Catalogs &amp; Filters</p>
              <div class="toggle-grid">
                <label class="toggle-item"><input type="checkbox" id="includeMovies" checked /> <span>Movie Rows</span></label>
                <label class="toggle-item"><input type="checkbox" id="includeSeries" checked /> <span>Series Rows</span></label>
                <label class="toggle-item"><input type="checkbox" id="includeTasteRow" checked /> <span>Top Genre Row</span></label>
                <label class="toggle-item"><input type="checkbox" id="includeHiddenGems" checked /> <span>Hidden Gems</span></label>
                <label class="toggle-item"><input type="checkbox" id="includeBecause" checked /> <span>Because You Watched</span></label>
                <label class="toggle-item"><input type="checkbox" id="includeAnime" checked /> <span>Include Anime</span></label>
                <label class="toggle-item"><input type="checkbox" id="includeAnimeRow" /> <span>Dedicated Anime Row</span></label>
                <label class="toggle-item"><input type="checkbox" id="hideUnreleased" checked /> <span>Hide Unreleased</span></label>
                <label class="toggle-item"><input type="checkbox" id="hideSequels" checked /> <span>Hide Sequels</span></label>
                <label class="toggle-item"><input type="checkbox" id="diversifyResults" checked /> <span>Diversify Genres</span></label>
              </div>

              <div class="field-row">
                <div class="field" style="margin-bottom:0">
                  <label for="minRating">Minimum TMDB Rating (0 to 9.0)</label>
                  <input type="number" id="minRating" min="0" max="9" step="0.1" value="6.0" />
                </div>
                <div class="field" style="margin-bottom:0">
                  <label for="seedCount">Watch History Seeds (3 to 20)</label>
                  <input type="number" id="seedCount" min="3" max="20" step="1" value="10" />
                </div>
              </div>
            </div>

            <div class="adv-section">
              <p class="section-label" style="margin-bottom:10px">Letterboxd &amp; Keys</p>
              <div class="field">
                <label for="letterboxdUsername">Letterboxd username (optional)</label>
                <input type="text" id="letterboxdUsername" placeholder="e.g. your_username or letterboxd.com/your_username" autocomplete="off" spellcheck="false" />
                <p class="field-hint">
                  Reads your public Letterboxd RSS feed (no login). 4–5★ ratings boost picks, ≤2★ ratings push similar movies down, and logged films are hidden.
                </p>
              </div>

              <div id="tmdbOptionalWrap" class="field" style="margin-bottom:0">
                <label for="tmdbKeyOptional">Custom TMDB Key (optional)</label>
                <input type="password" class="mono" id="tmdbKeyOptional" placeholder="Leave blank to use this host's shared TMDB key" autocomplete="off" spellcheck="false" />
              </div>
            </div>

            <div class="adv-section">
              <p class="section-label" style="margin-bottom:10px">Manual AuthKey Fallback</p>
              <div class="field">
                <label for="manualAuthKey">Stremio AuthKey</label>
                <input type="password" class="mono" id="manualAuthKey" placeholder="Paste authKey from web.stremio.com localStorage" autocomplete="off" spellcheck="false" />
                <p class="field-hint">
                  Optional fallback if you prefer pasting your key from <code>JSON.parse(localStorage.getItem("profile")).auth.key</code>.
                </p>
              </div>
              <div class="btn-group">
                <button type="button" class="btn btn-secondary btn-sm" id="useManualAppBtn">Install in Stremio</button>
                <button type="button" class="btn btn-outline btn-sm" id="useManualPreviewBtn">Preview Picks</button>
              </div>
            </div>
          </details>
        </section>

        <!-- Generated Link Fallback Card -->
        <section class="card reveal hidden" id="installCard" aria-labelledby="install-heading">
          <div class="card-header" style="margin-bottom:12px">
            <h2 class="card-title" id="install-heading">Ready to Install</h2>
            <p class="card-subtitle" id="encryptionNote">
              Keep this personal link private (share the /configure page with friends instead). If Stremio didn't open automatically, click below or paste it into Stremio's Addon search bar.
            </p>
          </div>
          <div class="url-box" id="manifestUrlBox"></div>
          <div class="btn-group">
            <a class="btn btn-accent btn-sm" id="stremioInstallLink" href="#">Open Stremio App</a>
            <a class="btn btn-secondary btn-sm" id="stremioWebLink" href="#" target="_blank" rel="noreferrer">Open Stremio Web</a>
            <button type="button" class="btn btn-outline btn-sm" id="copyUrlBtn">Copy URL</button>
            <button type="button" class="btn btn-outline btn-sm" id="previewAfterLinkBtn">Preview Picks</button>
          </div>
          <div id="copyStatus" class="alert" role="status" aria-live="polite" style="margin-top:14px;margin-bottom:0"></div>
        </section>
      </div>

      <!-- Right Column: Live Preview & Privacy -->
      <div>
        <section class="card reveal hidden" id="previewCard" aria-labelledby="preview-heading">
          <div class="card-header" style="margin-bottom:14px">
            <h2 class="card-title" id="preview-heading">Your Taste Profile</h2>
            <p class="card-subtitle" id="previewStats"></p>
          </div>
          <div id="tastePills" class="tag-row"></div>

          <h3 class="section-label">Top Movie Picks</h3>
          <div id="moviePreviewGrid" class="poster-grid"></div>

          <h3 class="section-label">Top Series Picks</h3>
          <div id="seriesPreviewGrid" class="poster-grid"></div>

          <details class="drawer" id="calcDrawer" style="margin-top:20px">
            <summary>
              <span>View calculation &amp; scoring breakdown</span>
              <svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m6 9 6 6 6-6"/>
              </svg>
            </summary>
            <div class="calc-formula">
              Final = (SpecRDLAE-MART + AniList + TMDB/Trakt) × Consensus × CoOccur × 2-Hop × IMDb/TMDB Quality × Genre × Lang × Plot × (1 + Creator/Writer/Studio/Theme)
            </div>
            <div id="calcContent"></div>
          </details>
        </section>

        <section class="card" aria-labelledby="privacy-heading">
          <div class="card-header" style="margin-bottom:16px">
            <h2 class="card-title" id="privacy-heading">Privacy &amp; how it works</h2>
            <p class="card-subtitle">Uses the same official device-linking flow that Stremio TV uses.</p>
          </div>
          <ul class="info-list">
            <li>
              <h3 class="info-heading">Zero passwords, zero third-party trackers</h3>
              <p class="info-text">
                Clicking Sign in opens Stremio's own <code>link.stremio.com</code> page. This site never asks for your password and loads no external fonts, cookies, or analytics scripts. Your session key is sent only to Stremio's servers (<code>api.strem.io</code> and <code>likes.stremio.com</code>) to read your library and likes.
              </p>
            </li>
            <li>
              <h3 class="info-heading">Encrypted URL, no database</h3>
              <p class="info-text">
                Once approved, your session key is encrypted with AES-256-GCM inside your personal manifest link. Treat that generated link like a private key (never share it in screenshots or chats). Accounts never mix, and you can self-host your own copy in one click if you prefer zero reliance on this host.
              </p>
            </li>
            <li>
              <h3 class="info-heading">Revoke anytime</h3>
              <p class="info-text">
                Uninstall the addon in Stremio and sign out of all sessions (or change your Stremio password) to invalidate the key immediately.
              </p>
            </li>
            <li>
              <h3 class="info-heading">Open source &amp; metadata credits</h3>
              <p class="info-text">
                Inspect every line or self-host at <a class="text-link" href="https://github.com/lilmad1/stremio-recommender" target="_blank" rel="noreferrer">github.com/lilmad1/stremio-recommender</a>. Uses TMDB API (not endorsed or certified by TMDB), official IMDb non-commercial ratings, MovieLens 32M, AniList GraphQL, and Fribb/anime-lists.
              </p>
            </li>
          </ul>
        </section>
      </div>
    </div>
  </main>

  <script>
    if (window.location.pathname !== "/configure" && window.location.pathname !== "/") {
      try { window.history.replaceState(null, "", "/configure"); } catch {}
    }
    const BOOT = ${bootData};
    let currentAuthKey = "";
    let pollTimer = null;
    let activePopup = null;

    const el = (id) => document.getElementById(id);
    const STAR_SVG = '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2Z"/></svg>';

    function cleanAuthKey(raw) {
      return String(raw || "").trim().replace(/^["']+|["']+$/g, "").trim();
    }

    function showBanner(kind, message, { focusBanner = false } = {}) {
      const box = el("statusBanner");
      box.className = "alert visible alert-" + kind;
      box.textContent = message;
      if (focusBanner) box.focus();
    }

    function stopPolling() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      el("linkPanel").classList.add("hidden");
    }

    if (!BOOT.hasServerTmdbKey) {
      el("tmdbRequiredWrap").classList.remove("hidden");
      el("tmdbOptionalWrap").classList.add("hidden");
    }
    if (!BOOT.encryptionEnabled) {
      el("encProofTitle").textContent = "Stateless personal link";
    }

    if (BOOT.initialPrefs) {
      el("includeMovies").checked = BOOT.initialPrefs.includeMovies;
      el("includeSeries").checked = BOOT.initialPrefs.includeSeries;
      if (BOOT.initialPrefs.includeTasteRow !== undefined) {
        el("includeTasteRow").checked = BOOT.initialPrefs.includeTasteRow;
      }
      el("includeHiddenGems").checked = BOOT.initialPrefs.includeHiddenGems;
      el("includeBecause").checked = BOOT.initialPrefs.includeBecauseYouWatched;
      el("includeAnime").checked = BOOT.initialPrefs.includeAnime;
      if (BOOT.initialPrefs.includeAnimeRow !== undefined) {
        el("includeAnimeRow").checked = BOOT.initialPrefs.includeAnimeRow;
      }
      if (BOOT.initialPrefs.hideUnreleased !== undefined) {
        el("hideUnreleased").checked = BOOT.initialPrefs.hideUnreleased;
      }
      if (BOOT.initialPrefs.hideSequels !== undefined) {
        el("hideSequels").checked = BOOT.initialPrefs.hideSequels;
      }
      if (BOOT.initialPrefs.diversifyResults !== undefined) {
        el("diversifyResults").checked = BOOT.initialPrefs.diversifyResults;
      }
      el("minRating").value = BOOT.initialPrefs.minRating;
      el("seedCount").value = BOOT.initialPrefs.seedCount;
      if (BOOT.initialPrefs.letterboxdUsername) {
        el("letterboxdUsername").value = BOOT.initialPrefs.letterboxdUsername;
      }
    }

    function collectConfig(authKey) {
      const tmdbKey = (
        BOOT.hasServerTmdbKey
          ? el("tmdbKeyOptional").value
          : el("tmdbKeyRequired").value
      ).trim();

      if (!tmdbKey && !BOOT.hasServerTmdbKey) {
        throw new Error("Enter a free TMDB API key first.");
      }

      const includeMovies = el("includeMovies").checked;
      const includeSeries = el("includeSeries").checked;
      if (!includeMovies && !includeSeries) {
        el("advancedDetails").open = true;
        throw new Error("Enable at least Movie Rows or Series Rows under Advanced.");
      }

      const parsedMinRating = parseFloat(el("minRating").value);
      const parsedSeedCount = parseInt(el("seedCount").value, 10);

      return {
        authKey,
        tmdbKey,
        includeMovies,
        includeSeries,
        includeTasteRow: el("includeTasteRow").checked,
        includeHiddenGems: el("includeHiddenGems").checked,
        includeBecauseYouWatched: el("includeBecause").checked,
        includeAnime: el("includeAnime").checked,
        includeAnimeRow: el("includeAnimeRow").checked,
        hideUnreleased: el("hideUnreleased").checked,
        hideSequels: el("hideSequels").checked,
        diversifyResults: el("diversifyResults").checked,
        minRating: Number.isFinite(parsedMinRating) ? parsedMinRating : 6.0,
        seedCount: Number.isFinite(parsedSeedCount) ? parsedSeedCount : 10,
        letterboxdUsername: el("letterboxdUsername").value.trim(),
      };
    }

    function markConnected(authKey) {
      currentAuthKey = authKey;
      el("connectedBar").classList.remove("hidden");
      el("previewBtn").classList.remove("hidden");
      el("linkAppBtn").querySelector("span").textContent = "Install in Stremio";
    }

    async function encodeAndLaunch(authKey, target) {
      const cfg = collectConfig(authKey);
      showBanner("info", "Creating your encrypted Stremio addon link...");

      const res = await fetch("/api/config/encode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cfg),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not create install link.");

      const webUrl =
        "https://web.stremio.com/#/addons?addon=" +
        encodeURIComponent(data.manifestUrl);

      el("installCard").classList.remove("hidden");
      el("manifestUrlBox").textContent = data.manifestUrl;
      el("stremioInstallLink").href = data.stremioUrl;
      el("stremioWebLink").href = webUrl;

      if (data.encrypted) {
        el("encryptionNote").textContent =
          "Your session key is AES-256-GCM encrypted in this link. Keep it private (share /configure with friends instead). If Stremio didn't open automatically, click below or paste it into Stremio's Addon search bar.";
      }

      showBanner(
        "success",
        target === "web"
          ? "Linked! Opening Stremio Web to install..."
          : "Linked! Sending you straight to Stremio to install..."
      );

      if (target === "web") {
        window.open(webUrl, "_blank", "noopener,noreferrer");
      } else {
        window.location.href = data.stremioUrl;
      }
    }

    async function startStremioLinkFlow(target) {
      stopPolling();

      // If already linked in this session, skip re-linking and launch straight to Stremio!
      if (currentAuthKey) {
        try {
          await encodeAndLaunch(currentAuthKey, target);
        } catch (err) {
          showBanner("error", err.message, { focusBanner: true });
        }
        return;
      }

      // Check TMDB requirement before opening popup
      if (!BOOT.hasServerTmdbKey && !el("tmdbKeyRequired").value.trim()) {
        showBanner("error", "Enter a free TMDB API key first.", { focusBanner: true });
        el("tmdbKeyRequired").focus();
        return;
      }

      // Open tab synchronously during click so popup blockers allow it
      activePopup = window.open("about:blank", "_blank");
      showBanner("info", "Starting official Stremio link...");

      try {
        const res = await fetch("https://link.stremio.com/api/v2/create?type=Create");
        const data = await res.json();
        const result = data?.result;
        if (!result?.code || !result?.link) {
          if (activePopup && !activePopup.closed) activePopup.close();
          throw new Error("Could not reach link.stremio.com. Try again or use Manual AuthKey below.");
        }

        el("linkCodeText").textContent = result.code;
        el("linkQrImg").src = result.qrcode || ("https://link.stremio.com/qr?data=" + encodeURIComponent(result.link));
        el("openLinkBtn").href = result.link;
        el("linkPanel").classList.remove("hidden");

        if (activePopup && !activePopup.closed) {
          activePopup.location.href = result.link;
          try { activePopup.opener = null; } catch {}
          showBanner("info", "Click Link on the Stremio tab that just opened (or scan the QR code).");
        } else {
          showBanner("info", "Tap 'Open link.stremio.com' below (or scan the QR code) to approve your account.");
        }

        const startedAt = Date.now();
        const maxWaitMs = 5 * 60 * 1000;

        pollTimer = setInterval(async () => {
          if (Date.now() - startedAt > maxWaitMs) {
            stopPolling();
            showBanner("error", "Link code expired. Click Sign in with Stremio to try again.", { focusBanner: true });
            return;
          }
          try {
            const pollRes = await fetch(
              "https://link.stremio.com/api/v2/read?type=Read&code=" + encodeURIComponent(result.code)
            );
            const pollData = await pollRes.json().catch(() => ({}));
            const authKey = pollData?.result?.authKey || pollData?.result?.auth_key;
            if (authKey) {
              stopPolling();
              if (activePopup && !activePopup.closed) {
                try { activePopup.close(); } catch {}
              }
              markConnected(authKey);
              await encodeAndLaunch(authKey, target);
            }
          } catch {
            // Keep polling across transient network hiccups
          }
        }, 2500);
      } catch (err) {
        stopPolling();
        showBanner("error", err.message, { focusBanner: true });
      }
    }

    el("linkAppBtn").addEventListener("click", () => startStremioLinkFlow("app"));
    el("linkWebBtn").addEventListener("click", () => startStremioLinkFlow("web"));
    el("cancelLinkBtn").addEventListener("click", () => {
      stopPolling();
      if (activePopup && !activePopup.closed) {
        try { activePopup.close(); } catch {}
      }
      showBanner("info", "Cancelled. Click Sign in with Stremio whenever you're ready.");
    });

    el("switchAccountBtn").addEventListener("click", () => {
      stopPolling();
      currentAuthKey = "";
      el("connectedBar").classList.add("hidden");
      el("previewBtn").classList.add("hidden");
      el("installCard").classList.add("hidden");
      el("previewCard").classList.add("hidden");
      el("manifestUrlBox").textContent = "";
      el("stremioInstallLink").href = "#";
      el("stremioWebLink").href = "#";
      el("manualAuthKey").value = "";
      el("tastePills").innerHTML = "";
      el("moviePreviewGrid").innerHTML = "";
      el("seriesPreviewGrid").innerHTML = "";
      el("calcContent").innerHTML = "";
      el("linkAppBtn").querySelector("span").textContent = "Sign in with Stremio & Install";
      showBanner("info", "Ready to link a different Stremio account.");
    });

    // Manual fallback handlers
    el("useManualAppBtn").addEventListener("click", async () => {
      const key = cleanAuthKey(el("manualAuthKey").value);
      if (!key) {
        showBanner("error", "Paste your Stremio AuthKey first.", { focusBanner: true });
        el("manualAuthKey").focus();
        return;
      }
      el("manualAuthKey").value = key;
      markConnected(key);
      try {
        await encodeAndLaunch(key, "app");
      } catch (err) {
        showBanner("error", err.message, { focusBanner: true });
      }
    });

    function renderPosterGrid(containerId, items) {
      const box = el(containerId);
      box.innerHTML = "";
      if (!items || items.length === 0) {
        const empty = document.createElement("p");
        empty.style.color = "var(--color-muted-foreground)";
        empty.style.fontSize = "13px";
        empty.style.margin = "0";
        empty.textContent = "No items yet.";
        box.appendChild(empty);
        return;
      }
      for (const m of items) {
        const card = document.createElement("article");
        card.className = "poster-card";

        const frame = document.createElement("div");
        frame.className = "poster-frame";
        if (m.poster) {
          const img = document.createElement("img");
          img.src = m.poster;
          img.alt = (m.name || "Title") + " poster";
          img.loading = "lazy";
          frame.appendChild(img);
        }

        const meta = document.createElement("div");
        meta.className = "poster-meta";

        const title = document.createElement("div");
        title.className = "poster-name";
        title.title = m.name || "";
        title.textContent = m.name || "";

        const sub = document.createElement("div");
        sub.className = "poster-sub";
        if (m.releaseInfo) {
          const yr = document.createElement("span");
          yr.textContent = m.releaseInfo;
          sub.appendChild(yr);
        }
        if (m.releaseInfo && m.imdbRating) {
          const dot = document.createElement("span");
          dot.textContent = "·";
          sub.appendChild(dot);
        }
        if (m.imdbRating) {
          const starWrap = document.createElement("span");
          starWrap.innerHTML = STAR_SVG;
          starWrap.style.display = "inline-flex";
          const rat = document.createElement("span");
          rat.textContent = m.imdbRating;
          sub.appendChild(starWrap);
          sub.appendChild(rat);
        }

        meta.appendChild(title);
        meta.appendChild(sub);
        card.appendChild(frame);
        card.appendChild(meta);
        box.appendChild(card);
      }
    }

    async function runPreview(authKey) {
      const cfg = collectConfig(authKey);
      showBanner("info", "Reading your Stremio watch history...");

      const res = await fetch("/api/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cfg),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Preview failed.");

      el("previewCard").classList.remove("hidden");
      const droppedTotal = (data.stats.droppedMoviesCount || 0) + (data.stats.droppedSeriesCount || 0);
      const lovedCount = data.stats.lovedCount || 0;
      const likedCount = data.stats.likedCount || 0;
      const lbCount = data.stats.letterboxdCount || 0;
      const basedOn = [...(data.basedOnMovies || []), ...(data.basedOnSeries || [])].slice(0, 6);
      const reactionSummary = [
        lovedCount > 0 ? lovedCount + " loved" : "",
        likedCount > 0 ? likedCount + " liked" : "",
        lbCount > 0 ? lbCount + " Letterboxd" : "",
        droppedTotal > 0 ? droppedTotal + " dropped/low-rated" : "",
      ].filter(Boolean).join(", ");
      el("previewStats").textContent =
        data.stats.totalLibraryItems + " library items (" +
        data.stats.movieSeedsCount + " movie seeds, " +
        data.stats.seriesSeedsCount + " series seeds" +
        (reactionSummary ? ", " + reactionSummary : "") +
        "). " +
        (basedOn.length > 0 ? "Based on: " + basedOn.join(", ") + "." : "No watched movies/series detected yet.");

      const pills = el("tastePills");
      pills.innerHTML = "";
      const genres = [...new Set([...(data.movieGenres || []), ...(data.seriesGenres || [])])];
      for (const g of genres) {
        const span = document.createElement("span");
        span.className = "tag";
        span.textContent = g;
        pills.appendChild(span);
      }
      for (const c of (data.topCreators || []).slice(0, 4)) {
        const span = document.createElement("span");
        span.className = "tag tag-creator";
        span.textContent = c;
        pills.appendChild(span);
      }
      for (const s of (data.topStudios || []).slice(0, 4)) {
        const span = document.createElement("span");
        span.className = "tag tag-studio";
        span.textContent = s;
        pills.appendChild(span);
      }
      for (const t of (data.topThemes || []).slice(0, 5)) {
        const span = document.createElement("span");
        span.className = "tag tag-theme";
        span.textContent = "#" + t;
        pills.appendChild(span);
      }

      renderPosterGrid("moviePreviewGrid", data.previewMovies);
      renderPosterGrid("seriesPreviewGrid", data.previewSeries);
      renderCalculation(data.calculation);
      showBanner("success", "Preview loaded.");
      el("previewCard").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }

    function renderCalculation(calc) {
      const container = el("calcContent");
      container.innerHTML = "";
      if (!calc) return;

      const addSection = (titleText) => {
        const block = document.createElement("div");
        block.className = "calc-block";
        const h = document.createElement("h4");
        h.className = "section-label";
        h.textContent = titleText;
        block.appendChild(h);
        container.appendChild(block);
        return block;
      };

      const renderSeedTable = (label, seeds, dropped) => {
        if ((!seeds || seeds.length === 0) && (!dropped || dropped.length === 0)) return;
        const block = addSection(label);
        if (seeds && seeds.length > 0) {
          const table = document.createElement("table");
          table.className = "seed-table";
          table.innerHTML =
            "<thead><tr><th>Title</th><th>Status</th><th class='num'>Eng</th><th class='num'>Rec</th><th class='num'>Weight</th></tr></thead>";
          const tbody = document.createElement("tbody");
          for (const s of seeds.slice(0, 10)) {
            const tr = document.createElement("tr");
            tr.innerHTML =
              "<td></td><td></td><td class='num'></td><td class='num'></td><td class='num'></td>";
            tr.children[0].textContent = s.title;
            tr.children[1].textContent =
              s.status + (s.seedBucket === "all_time" ? " (all-time)" : "");
            tr.children[2].textContent = s.engagement ?? "-";
            tr.children[3].textContent = s.recency ?? "-";
            tr.children[4].textContent = s.seedWeight ?? "-";
            tbody.appendChild(tr);
          }
          table.appendChild(tbody);
          block.appendChild(table);
        }
        if (dropped && dropped.length > 0) {
          const p = document.createElement("p");
          p.className = "field-hint";
          p.textContent = "Dropped negative signals: " + dropped.map((d) => d.title).join(", ");
          block.appendChild(p);
        }
      };

      const renderBars = (label, taste) => {
        if (!taste || (!taste.genres?.length && !taste.negGenres?.length)) return;
        const block = addSection(
          label + (taste.preferredYear ? " (era ~" + taste.preferredYear + ")" : "")
        );
        const list = document.createElement("div");
        list.className = "bar-list";
        for (const g of taste.genres || []) {
          const row = document.createElement("div");
          row.className = "bar-row";
          row.innerHTML =
            "<span class='bar-name'></span><div class='bar-track'><div class='bar-fill'></div></div><span class='bar-pct'></span>";
          row.children[0].textContent = g.name;
          row.children[1].firstChild.style.width = g.pct + "%";
          row.children[2].textContent = g.pct + "%";
          list.appendChild(row);
        }
        for (const ng of taste.negGenres || []) {
          const row = document.createElement("div");
          row.className = "bar-row";
          row.innerHTML =
            "<span class='bar-name'></span><div class='bar-track'><div class='bar-fill bar-fill-neg'></div></div><span class='bar-pct'></span>";
          row.children[0].textContent = "-" + ng.name;
          row.children[1].firstChild.style.width = ng.pct + "%";
          row.children[2].textContent = "-" + ng.pct + "%";
          list.appendChild(row);
        }
        block.appendChild(list);
      };

      const renderPickMath = (label, items) => {
        if (!items || items.length === 0) return;
        const block = addSection(label);
        const list = document.createElement("div");
        list.className = "pick-math-list";
        for (const item of items) {
          const b = item.breakdown || {};
          const d = item.deepBreakdown || {};
          const card = document.createElement("div");
          card.className = "pick-math-card";

          const head = document.createElement("div");
          head.className = "pick-math-head";
          const title = document.createElement("span");
          title.className = "pick-math-title";
          title.textContent = "#" + item.rank + " " + item.title + (item.year ? " (" + item.year + ")" : "");
          const score = document.createElement("span");
          score.className = "pick-math-score";
          score.textContent = "Score " + item.finalScore;
          head.appendChild(title);
          head.appendChild(score);
          card.appendChild(head);

          const meta = document.createElement("div");
          meta.className = "pick-math-meta";
          const why = [];
          if (item.seedTitles?.length) why.push("From: " + item.seedTitles.slice(0, 3).join(", "));
          if (item.reasons?.length) why.push(item.reasons[0]);
          if (item.matchedCreators?.length) why.push("Creator: " + item.matchedCreators.join(", "));
          if (item.matchedStudios?.length) why.push("Studio: " + item.matchedStudios.join(", "));
          if (item.matchedThemes?.length) why.push("Themes: " + item.matchedThemes.join(", "));
          meta.textContent = why.join(" · ") || "Matched via taste profile";
          card.appendChild(meta);

          const chips = document.createElement("div");
          chips.className = "pick-math-chips";
          const addChip = (txt, cls) => {
            const s = document.createElement("span");
            s.className = cls || "math-chip";
            s.textContent = txt;
            chips.appendChild(s);
          };
          if (b.lgbmMargin !== null && b.lgbmMargin !== undefined) {
            addChip("MART " + Math.round((b.mlSim || 0) * 100) + "%", "math-chip math-chip-ml");
            if (b.easeNorm > 0.05) addChip("RDLAE " + Math.round(b.easeNorm * 100) + "%");
          } else if (b.easeNorm > 0.05) {
            addChip("RDLAE " + Math.round(b.easeNorm * 100) + "%", "math-chip math-chip-ml");
            if (b.svdSim > 0) addChip("Spec " + Math.round(b.svdSim * 100) + "%");
          } else if (b.mlSim > 0) {
            addChip("ML " + Math.round(b.mlSim * 100) + "%", "math-chip math-chip-ml");
          }
          if (Array.isArray(b.sources) && b.sources.includes("anilist")) addChip("AniList", "math-chip math-chip-ml");
          if (Array.isArray(b.sources) && b.sources.includes("trakt")) addChip("Trakt");
          if (b.consensusBoost > 1) addChip("consensus x" + b.consensusBoost);
          if (b.rawSignal !== undefined) addChip("raw " + b.rawSignal);
          if (b.coOccurrenceBoost > 1) addChip("co-occur x" + b.coOccurrenceBoost);
          if (b.reciprocalBoost > 1) addChip("2-hop x" + b.reciprocalBoost);
          if (b.genreMultiplier !== undefined) addChip("genre x" + b.genreMultiplier);
          if (b.langMultiplier !== undefined && b.langMultiplier !== 1) addChip("lang x" + b.langMultiplier);
          if (b.synopsisMultiplier !== undefined && b.synopsisMultiplier !== 1) {
            const semTag = calc.mlSummary?.semanticMode === "neural-bge" ? "BGE x" : "plot x";
            addChip(semTag + b.synopsisMultiplier);
          }
          const imdbR = d.imdbRating || b.imdbRating;
          const imdbV = d.imdbVotes || b.imdbVotes;
          if (imdbR) {
            const kVotes = imdbV >= 1000 ? Math.round(imdbV / 1000) + "k" : String(imdbV || "");
            addChip("IMDb " + Number(imdbR).toFixed(1) + (kVotes ? " (" + kVotes + ")" : ""));
          } else if (b.bayesianRating !== undefined) {
            const avg = Number(b.voteAverage || 0).toFixed(1);
            addChip("TMDB " + avg + " (" + b.voteCount + "v -> " + b.bayesianRating + ")");
          }
          if (b.voteConfidence !== undefined) addChip("conf x" + b.voteConfidence);
          if (d.directorBonus > 0) addChip("director +" + Math.round(d.directorBonus * 100) + "%");
          if (d.writerBonus > 0) addChip("writer +" + Math.round(d.writerBonus * 100) + "%");
          if (d.studioBonus > 0) addChip("studio +" + Math.round(d.studioBonus * 100) + "%");
          if (d.castBonus > 0) addChip("cast +" + Math.round(d.castBonus * 100) + "%");
          if (d.keywordBonus > 0) addChip("themes +" + Math.round(d.keywordBonus * 100) + "%");
          if (b.droppedPenalty < 1) addChip("dropped x" + b.droppedPenalty);
          card.appendChild(chips);

          list.appendChild(card);
        }
        block.appendChild(list);
      };

      const renderMlClusters = (ml) => {
        if (!ml || !ml.modelLoaded || !ml.matchedCount || !ml.clusters?.length) return;
        const arch = ml.architecture || "SpecRDLAE-MART";
        const block = addSection("ML Taste Clusters (" + arch + ")");
        const note = document.createElement("p");
        note.className = "ml-summary-note";
        note.textContent =
          "Matched " + ml.matchedCount + " movie" + (ml.matchedCount === 1 ? "" : "s") +
          " from your library across " + ml.clusters.length + " taste cluster" +
          (ml.clusters.length === 1 ? "" : "s") + ".";
        block.appendChild(note);

        const list = document.createElement("div");
        list.className = "ml-cluster-list";
        for (const c of ml.clusters) {
          const row = document.createElement("div");
          row.className = "ml-cluster-row";
          const pct = document.createElement("span");
          pct.className = "ml-cluster-pct";
          pct.textContent = (c.weightPct || 0) + "%";
          const seeds = document.createElement("span");
          seeds.className = "ml-cluster-seeds";
          seeds.textContent = (c.seedTitles || []).join(", ");
          row.appendChild(pct);
          row.appendChild(seeds);
          list.appendChild(row);
        }
        block.appendChild(list);
      };

      renderMlClusters(calc.mlSummary);
      renderSeedTable("Movie Seeds Used (Engagement × Recency)", calc.movieSeeds, calc.droppedMovies);
      renderBars("Movie Genre Affinity", calc.movieTaste);
      renderPickMath("Movie Score Breakdown", calc.movieBreakdown);

      renderSeedTable("Series Seeds Used (Engagement × Recency)", calc.seriesSeeds, calc.droppedSeries);
      renderBars("Series Genre Affinity", calc.seriesTaste);
      renderPickMath("Series Score Breakdown", calc.seriesBreakdown);
    }

    el("previewBtn").addEventListener("click", async () => {
      if (!currentAuthKey) return;
      try { await runPreview(currentAuthKey); } catch (err) { showBanner("error", err.message, { focusBanner: true }); }
    });
    el("previewAfterLinkBtn").addEventListener("click", async () => {
      if (!currentAuthKey) return;
      try { await runPreview(currentAuthKey); } catch (err) { showBanner("error", err.message, { focusBanner: true }); }
    });
    el("useManualPreviewBtn").addEventListener("click", async () => {
      const key = cleanAuthKey(el("manualAuthKey").value);
      if (!key) {
        showBanner("error", "Paste your Stremio AuthKey first.", { focusBanner: true });
        el("manualAuthKey").focus();
        return;
      }
      el("manualAuthKey").value = key;
      markConnected(key);
      try { await runPreview(key); } catch (err) { showBanner("error", err.message, { focusBanner: true }); }
    });

    el("copyUrlBtn").addEventListener("click", async () => {
      const url = el("manifestUrlBox").textContent;
      const box = el("copyStatus");
      try {
        await navigator.clipboard.writeText(url);
        box.className = "alert visible alert-success";
        box.textContent = "Copied. Paste it into Stremio -> Addons -> Search bar.";
      } catch {
        box.className = "alert visible alert-info";
        box.textContent = "Select and copy the URL from the box above.";
      }
    });
  </script>
</body>
</html>`;
}
