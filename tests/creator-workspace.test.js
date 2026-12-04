import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleToolCall } from '../src/index.js';
import { withPage } from '../src/browser/session-scope.js';
import { saveProjects } from '../src/navigation/project-navigator.js';
import { closeLogger } from '../src/utils/logger.js';
import { w00LaunchBrowser, w00CloseBrowser } from './helpers/w00-dom.js';

let browser;
const tempDirs = [];
beforeAll(async () => { browser = await w00LaunchBrowser(); });
afterEach(async () => {
  await closeLogger();
  vi.unstubAllEnvs();
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});
afterAll(w00CloseBrowser);
const home = 'https://flow.google.com/';

async function inspect(html, url = home) {
  const page = await browser.newPage();
  await page.route(home + '**', route => route.fulfill({ contentType: 'text/html', body: html }));
  try {
    return await withPage(page, async () => {
      const open = await handleToolCall('flow_open', { url, waitFor: 0 });
      const status = await handleToolCall('flow_status', {});
      return [open, status].map(r => JSON.parse(r.content[0].text));
    });
  } finally { await page.close(); }
}

describe('creator workspace readiness', () => {
  const account = '<button aria-label="Google Account: fixture@example.com">Account</button>';
  it('returns the visible account picker and its observed project links', async () => {
    const markup = account + '<flow-projects-page><button class="new-project-button">New project</button>' +
      '<flow-project-card><a href="/project/one">Open</a><span class="project-title-text">Chart</span></flow-project-card>' +
      '<flow-project-card hidden><a href="/project/hidden">Old</a></flow-project-card></flow-projects-page>';
    const [open, status] = await inspect(markup);
    for (const result of [open, status]) {
      expect(result.surface).toBe('project_picker');
      expect(result.projects).toEqual([{ name: 'Chart', url: home + 'project/one' }]);
    }
    expect(open.isLoggedIn).toBe(true);
    expect(status.flowAccessible).toBe(true);
  });

  it('reports the foreground blocker before interpreting the underlying error', async () => {
    const error = '<h1>Page not found</h1>';
    const dialog = '<div role="dialog" aria-modal="true"><button>View all changelogs</button></div>';
    const [open, status] = await inspect(account + error + dialog, home + 'project/gone');
    for (const result of [open, status]) {
      expect(result).toMatchObject({ surface: 'dialog', projectState: 'unknown', blocker: 'Flow changelog' });
      expect(result.nextAction).toMatch(/next arrow/i);
    }
    const [missing] = await inspect(error, home + 'project/gone');
    expect(missing).toMatchObject({ app: 'error_404', nextAction: expect.stringMatching(/gone.*picker/i) });
  });

  it('marks last_verified only after inspecting a usable project and never creates replacement projects', async () => {
    const flowHome = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-workspace-reg-'));
    tempDirs.push(flowHome);
    vi.stubEnv('FLOW_HOME', flowHome);
    saveProjects({
      projects: [
        { name: 'Chart Lesson', url: home + 'project/one' },
        { name: 'Missing Lesson', url: home + 'project/gone' },
      ],
    });

    const error = '<h1>Page not found</h1>';
    const dialog = '<div role="dialog" aria-modal="true"><button>View all changelogs</button></div>';
    const readyShell = account + '<nav><a href="/">Home</a></nav><div contenteditable="true"></div>';
    let currentHtml = readyShell + dialog;
    const page = await browser.newPage();
    await page.route(home + '**', route => route.fulfill({ contentType: 'text/html', body: currentHtml }));
    try {
      await withPage(page, async () => {
        const blocked = JSON.parse((await handleToolCall('flow_open', { url: home + 'project/one', waitFor: 0 })).content[0].text);
        expect(blocked).toMatchObject({ surface: 'dialog', projectState: 'unknown' });
        let listed = JSON.parse((await handleToolCall('flow_list_projects', {})).content[0].text);
        expect(listed.count).toBe(2);
        expect(listed.projects.every(p => p.last_verified === null)).toBe(true);

        // Once the dialog closes in Chrome, flow_status verifies the underlying project and records last_verified.
        await page.locator('[role="dialog"]').evaluate(el => el.remove());
        const verified = JSON.parse((await handleToolCall('flow_status', {})).content[0].text);
        expect(verified).toMatchObject({ flowAccessible: true, appState: 'ready' });
        listed = JSON.parse((await handleToolCall('flow_list_projects', {})).content[0].text);
        expect(listed.count).toBe(2);
        expect(listed.projects.find(p => p.url.endsWith('/one'))).toMatchObject({
          last_verified: expect.any(String),
          last_verified_account: 'fixture@example.com',
        });

        // A genuinely missing registered project names it in nextAction and creates no replacement.
        currentHtml = error;
        const missing = JSON.parse((await handleToolCall('flow_open', { url: home + 'project/gone', waitFor: 0 })).content[0].text);
        expect(missing).toMatchObject({ app: 'error_404', nextAction: expect.stringMatching(/Missing Lesson.*gone.*picker/i) });
        listed = JSON.parse((await handleToolCall('flow_list_projects', {})).content[0].text);
        expect(listed.count).toBe(2);
        expect(listed.projects.find(p => p.url.endsWith('/gone')).last_verified).toBeNull();
      });
    } finally { await page.close(); }
  });
});
