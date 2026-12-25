#!/usr/bin/env node
/**
 * Build step for Netlify (and local prep).
 *  1. Vendors @supabase/supabase-js and pdf.js into public/vendor so the site
 *     has ZERO external CDN dependencies.
 *  2. Generates public/config.js from environment variables when they are set
 *     (falls back to the committed placeholder file otherwise).
 */
import { mkdirSync, copyFileSync, existsSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pub = join(root, 'public');
const nm = join(root, 'node_modules');

function ensureDir(p) { mkdirSync(p, { recursive: true }); }

// ---------- 1. vendor libraries ----------
try {
  const supa = join(nm, '@supabase/supabase-js', 'dist');
  if (existsSync(supa)) {
    ensureDir(join(pub, 'vendor', 'supabase'));
    cpSync(supa, join(pub, 'vendor', 'supabase'), { recursive: true });
    console.log('[prepare] vendored supabase-js');
  } else {
    console.warn('[prepare] @supabase/supabase-js not installed yet — run npm install');
  }
} catch (e) { console.warn('[prepare] supabase vendor failed:', e.message); }

try {
  const pdfjs = join(nm, 'pdfjs-dist', 'build');
  if (existsSync(pdfjs)) {
    ensureDir(join(pub, 'vendor', 'pdfjs'));
    for (const f of ['pdf.mjs', 'pdf.worker.mjs']) {
      const src = join(pdfjs, f);
      if (existsSync(src)) copyFileSync(src, join(pub, 'vendor', 'pdfjs', f));
    }
    // legacy build (used by server-side text extraction helpers, kept for parity)
    const legacy = join(nm, 'pdfjs-dist', 'legacy', 'build');
    if (existsSync(legacy)) {
      ensureDir(join(pub, 'vendor', 'pdfjs', 'legacy'));
      for (const f of ['pdf.mjs', 'pdf.worker.mjs']) {
        const src = join(legacy, f);
        if (existsSync(src)) copyFileSync(src, join(pub, 'vendor', 'pdfjs', 'legacy', f));
      }
    }
    console.log('[prepare] vendored pdfjs-dist');
  } else {
    console.warn('[prepare] pdfjs-dist not installed yet — run npm install');
  }
} catch (e) { console.warn('[prepare] pdfjs vendor failed:', e.message); }

// ---------- 2. public runtime config ----------
const cfgPath = join(pub, 'config.js');
const envCfg = {
  SUPABASE_URL: process.env.SUPABASE_URL || '',
  SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY || '',
  SITE_URL: process.env.SITE_URL || '',
  SITE_NAME: process.env.SITE_NAME || 'EduPortal',
  AUTH_EMAIL_DOMAIN: process.env.AUTH_EMAIL_DOMAIN || 'eduportal.local'
};

if (envCfg.SUPABASE_URL && envCfg.SUPABASE_ANON_KEY) {
  const body = `// Generated at build time from environment variables. Do not edit by hand.\nwindow.APP_CONFIG = ${JSON.stringify(envCfg, null, 2)};\n`;
  writeFileSync(cfgPath, body);
  console.log('[prepare] wrote public/config.js from environment');
} else if (!existsSync(cfgPath)) {
  writeFileSync(cfgPath,
    `// Fill in your Supabase project values (Project Settings -> API), then redeploy.\n` +
    `window.APP_CONFIG = {\n  SUPABASE_URL: "https://YOUR-PROJECT-REF.supabase.co",\n` +
    `  SUPABASE_ANON_KEY: "YOUR_SUPABASE_ANON_KEY",\n  SITE_URL: "",\n` +
    `  SITE_NAME: "EduPortal",\n  AUTH_EMAIL_DOMAIN: "eduportal.local"\n};\n`);
  console.log('[prepare] wrote placeholder public/config.js');
} else {
  console.log('[prepare] using existing public/config.js');
}

console.log('[prepare] done');
