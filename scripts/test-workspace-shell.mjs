#!/usr/bin/env node
/** Persistent Codex-style workspace shell contract. No Chrome. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'app/workspace.css'), 'utf8');
const js = fs.readFileSync(path.join(ROOT, 'app/workspace.js'), 'utf8');
const overview = fs.readFileSync(path.join(ROOT, 'app/overview/index.html'), 'utf8');
const studio = fs.readFileSync(path.join(ROOT, 'app/studio/index.html'), 'utf8');
const studioCss = fs.readFileSync(path.join(ROOT, 'app/studio/style.css'), 'utf8');
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('root is an app shell with skip link and three landmarks', () => {
  assert.match(html, /class="workspace-skip" href="#workspaceFrame"/);
  assert.match(html, /<aside[^>]+id="workspaceSidebar"[^>]+aria-label="工作台导航"/);
  assert.match(html, /<main[^>]+id="workspaceMain"/);
  assert.match(html, /<aside[^>]+id="workspaceInspector"[^>]+aria-labelledby="inspectorTitle"/);
  assert.match(html, /<iframe[^>]+id="workspaceFrame"[^>]+title="CVS Studio 创作工具"/);
});

test('all legacy surfaces remain reachable from the shell', () => {
  for (const route of ['studio', 'wizard', 'script', 'canvas', 'frames', 'versions', 'review', 'verify', 'browser', 'overview']) {
    assert.match(html, new RegExp(`data-route="${route}"`));
  }
  assert.match(html, /id="briefComposer"/);
  assert.match(html, /id="buildButton"/);
});

test('overview preserves the previous landing content and resolves assets from /app/', () => {
  assert.match(overview, /<base href="\/app\/">/);
  assert.equal((overview.match(/class="card"/g) || []).length, 8);
  assert.equal((overview.match(/class="case-card"/g) || []).length, 12);
  assert.match(overview, /href="\.\/studio\/\?panel=flow&style=flat&brief=/);
});

test('workspace styles define desktop, drawer and mobile breakpoints', () => {
  assert.match(css, /grid-template-columns: var\(--workspace-sidebar-w\) minmax\(0, 1fr\) var\(--workspace-inspector-w\)/);
  assert.match(css, /@media \(max-width: 1080px\)/);
  assert.match(css, /@media \(max-width: 820px\)/);
  assert.match(css, /@media \(max-width: 600px\)/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /\.workspace-skip:focus/);
});

test('workspace script avoids innerHTML and checks project existence before fetching spec', () => {
  assert.doesNotMatch(js, /\.innerHTML\s*=/);
  assert.ok(js.indexOf("fetch('/api/projects'") < js.indexOf("fetch(`/api/project?project="));
  assert.match(js, /data-route/);
  assert.match(js, /registerCommand/);
  assert.match(js, /popstate/);
});

test('Studio resets transient work before installing the new project load controller', () => {
  const app = fs.readFileSync(path.join(ROOT, 'app/studio/app.js'), 'utf8');
  const start = app.indexOf('async function reloadProject');
  const end = app.indexOf('\nasync function ', start + 1);
  const reload = app.slice(start, end < 0 ? undefined : end);
  assert.ok(reload.indexOf('resetTransientState();') >= 0);
  assert.ok(reload.indexOf('resetTransientState();') < reload.indexOf('state.projectLoadController = controller;'));
});

test('verify page consumes the shared accessible color system', () => {
  const verify = fs.readFileSync(path.join(ROOT, 'app/verify/index.html'), 'utf8');
  assert.match(verify, /\/app\/shared\/tokens\.css/);
  assert.match(verify, /\/app\/shared\/base\.css/);
});

test('Studio embedded mode removes duplicate chrome and keeps tool tabs', () => {
  assert.match(studio, /classList\.add\('is-embedded'\)/);
  assert.match(studioCss, /\.is-embedded \.topbar/);
  assert.match(studioCss, /\.is-embedded \.sidebar/);
  assert.match(studioCss, /\.is-embedded \.nav-item/);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(error?.stack || error);
  }
}
console.log(`\n${tests.length - failed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
