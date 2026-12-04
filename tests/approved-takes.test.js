import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { handleToolCall } from '../src/index.js';
import { jobQueue } from '../src/queue/job-queue.js';
import { withPage } from '../src/browser/session-scope.js';
import { getTakeDir, resolveTakeBinding, recordTakeConfirmation, saveTakePreparation } from '../src/script/take-store.js';
import { closeLogger } from '../src/utils/logger.js';
import { getReservedProjectCredits } from '../src/utils/project-credit-budget.js';
import { w00CloseBrowser, w00LaunchBrowser } from './helpers/w00-dom.js';

const project = 'https://flow.google.com/project/take-fixture';
const account = 'creator@example.com';
const assetOne = '11111111-1111-4111-8111-111111111111';
const assetTwo = '22222222-2222-4222-8222-222222222222';
const assetThree = '33333333-3333-4333-8333-333333333333';
const unrelated = '44444444-4444-4444-8444-444444444444';
const rpc = 'YhhmEf';
const model = 'Veo 3.1 - Fast';

let home;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-approved-takes-'));
  vi.stubEnv('FLOW_HOME', home);
  jobQueue.reset();
});
afterEach(async () => {
  jobQueue.reset();
  await closeLogger();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});
afterAll(w00CloseBrowser);

async function call(tool, args, page) {
  const dispatch = () => handleToolCall(tool, args);
  const result = await (page ? withPage(page, dispatch) : dispatch());
  return JSON.parse(result.content[0].text);
}

async function story() {
  const created = await call('flow_script_create', {
    scriptId: 'comparison',
    binding: { accountKey: account, projectId: 'take-fixture' },
    brief: { title: 'Comparing charts', aspectRatio: '16:9', fps: 24, targetDurationSec: 12 },
    bible: { locations: [{ id: 'classroom' }] },
    scenes: [{ id: 'lesson', locationId: 'classroom' }],
    shots: [
      { id: 'first-shot', sceneId: 'lesson', plannedSourceFrames: 96, model, sourceKind: 'generated_video' },
      { id: 'second-shot', sceneId: 'lesson', plannedSourceFrames: 96, model, sourceKind: 'generated_video' },
      { id: 'local-chart', sceneId: 'lesson', plannedSourceFrames: 96, sourceKind: 'local_graphic' },
    ],
  });
  return { scriptId: created.story.scriptId, revisionId: created.story.revisionId };
}

function videoBytes(marker) {
  return Buffer.from(`\0\0\0\x18ftypmp42fixture:${marker}`);
}

function tile({ assetId, thumbnail, previewId, bytes, title = 'Chart comparison' }) {
  return `<flow-video-tile style="display:block" ${assetId ? `data-asset-id="${assetId}"` : ''} data-title="${title}">
    ${thumbnail ? `<img src="${thumbnail}" ${previewId ? `data-media-id="${previewId}"` : ''}>` : ''}<button aria-label="Download" onclick="const a=document.createElement('a');a.href='data:video/mp4;base64,${bytes.toString('base64')}';a.download='take.mp4';a.click()">Download</button></flow-video-tile>`;
}

async function fixture() {
  let submissions = [];
  let gallery = '';
  const browser = await w00LaunchBrowser();
  const page = await browser.newPage();
  const composer = `<flow-base-prompt-box id="composer" style="display:block" data-account="${account}" data-project="take-fixture">
  <div contenteditable="true" aria-label="Video prompt"></div><div id="chips"></div><div id="slots"></div><div id="uploads"></div>
  <button aria-label="Settings trigger" onclick="openPanel()">Video 720p 4s 16:9 x2</button>
  <button aria-label="Add ingredients to the prompt box">Add ingredients</button>
  <button class="agent-mode-chip" aria-pressed="false">Agent</button><button aria-label="Generate" onclick="submitFixture()">Generate</button></flow-base-prompt-box>
  <div role="dialog" id="panel"><button class="mat-mdc-menu-trigger">${model} arrow_drop_down</button>
  <button>Image</button><button aria-pressed="true">Video</button><button aria-pressed="true">16:9</button>
  <button aria-pressed="true">x2</button><button aria-pressed="true">4s</button><button aria-pressed="true">720p</button>
  <p>Generating will use 2 credits total</p></div>
  <script>
  const panel=document.getElementById('panel');const markup=panel.innerHTML;
  function openPanel(){panel.innerHTML=markup;panel.style.display='block'}
  document.addEventListener('keydown',e=>{if(e.key==='Escape'){panel.innerHTML='';panel.style.display='none'}});
  function submitFixture(){const prompt=document.querySelector('[contenteditable]').textContent;const calls=JSON.stringify([[['${rpc}',JSON.stringify([prompt]),null,'generic']]]);return fetch('/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=${rpc}',{method:'POST',body:new URLSearchParams({'f.req':calls})});}
  </script>`;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('rpcids') === rpc) {
      const variants = submissions.shift() || [];
      const body = [[ 'wrb.fr', rpc, JSON.stringify([null, null, null, variants.map(id => [id, 'take-fixture', null, 'pending'])]) ]];
      return route.fulfill({ contentType: 'text/plain', body: JSON.stringify(body) });
    }
    return route.fulfill({ contentType: 'text/html', body: `<body><span data-account-email="${account}"></span>${composer}<main>${gallery}</main></body>` });
  });
  await page.goto(project);
  return { page, setGallery: value => { gallery = value; }, setSubmissions: value => { submissions = value; } };
}

describe('durable approved video takes', { timeout: 60000 }, () => {
  it('tracks public prepare and confirm results, then preserves the explicitly approved variant after reload and queue reset', async () => {
    const binding = await story();
    const { page, setGallery, setSubmissions } = await fixture();
    const firstBytes = videoBytes('first option');
    const selectedBytes = videoBytes('second option');
    const secondShot = videoBytes('later shot');
    try {
      setSubmissions([[assetOne, assetTwo], [assetThree]]);
      const prepare = (shotId) => call('flow_generate_video', { ...binding, shotId, prompt: 'Compare the bars', model, quantity: 2 }, page);
      const first = await prepare('first-shot');
      expect(first).toMatchObject({ status: 'ready_for_confirmation', take: { ...binding, shotId: 'first-shot', jobId: first.jobId } });
      await expect(call('flow_take', { ...first.take, action: 'candidates' }, page)).resolves.toMatchObject({ status: 'preparation_only' });
      const confirm = () => call('flow_generate_confirm', { job_id: first.jobId, wait_ms: 1000 }, page);
      const takeLock = path.join(getTakeDir(first.take, first.jobId), 'manifest.json.lock');
      fs.writeFileSync(takeLock, 'fixture take lock');
      await expect(confirm()).rejects.toMatchObject({ code: 'LOCK_HELD' });
      fs.unlinkSync(takeLock);
      expect(getReservedProjectCredits({ account, projectId: 'take-fixture' })).toBe(0);

      const ledgerDir = path.join(home, 'project-credit-budgets');
      const ledgerKey = createHash('sha256').update(JSON.stringify([account, 'take-fixture'])).digest('hex');
      fs.mkdirSync(ledgerDir, { recursive: true });
      const budgetLock = path.join(ledgerDir, `${ledgerKey}.json.lock`);
      fs.writeFileSync(budgetLock, 'fixture budget lock');
      await expect(confirm()).rejects.toThrow(/credit budget is locked/);
      fs.unlinkSync(budgetLock);
      await expect(call('flow_take', { ...first.take, action: 'candidates' }, page)).resolves.toMatchObject({ status: 'preparation_only' });
      const confirmed = await confirm();
      expect(confirmed).toMatchObject({ take: { ...first.take, mediaIds: [assetOne, assetTwo] } });
      const second = await prepare('second-shot');
      await call('flow_generate_confirm', { job_id: second.jobId, wait_ms: 1000 }, page);

      setGallery(tile({ assetId: assetThree, bytes: secondShot }));
      await page.reload();
      const early = await call('flow_take', { ...first.take, action: 'candidates' }, page);
      expect(early.assets).toEqual([]);
      setGallery([
        tile({ assetId: assetThree, bytes: secondShot }),
        tile({ assetId: assetTwo, bytes: selectedBytes }),
        tile({ assetId: assetOne, bytes: firstBytes }),
      ].join(''));
      await page.reload();
      const choices = await call('flow_take', { ...first.take, action: 'candidates' }, page);
      expect(choices.assets.map(asset => [asset.assetId, asset.evidence])).toEqual([
        [assetTwo, 'submission_media_id'], [assetOne, 'submission_media_id'],
      ]);
      const approved = await call('flow_take', { ...first.take, action: 'approve', assetId: assetTwo }, page);
      const hash = createHash('sha256').update(selectedBytes).digest('hex');
      expect(approved).toMatchObject({ status: 'verified', asset: { remoteMediaId: assetTwo }, hash });
      expect(fs.readFileSync(approved.path)).toEqual(selectedBytes);

      setGallery(tile({ assetId: unrelated, bytes: videoBytes('newest unrelated') }));
      await page.reload();
      jobQueue.reset();
      expect(await call('flow_take', { ...first.take, action: 'get' })).toEqual(approved);
      const updated = await call('flow_script_update', { scriptId: binding.scriptId, expectedRevision: 1, patch: { brief: { title: 'Updated lesson' } } });
      expect(updated.story.revisionId).not.toBe(binding.revisionId);
      expect(await call('flow_take', { ...first.take, action: 'get' })).toEqual(approved);
      await expect(call('flow_take', { ...first.take, action: 'get', revisionId: updated.story.revisionId })).resolves.toMatchObject({ status: 'not_found' });
      await expect(call('flow_take', { ...first.take, action: 'get', shotId: 'second-shot' })).resolves.toMatchObject({ status: 'not_found' });
      fs.writeFileSync(approved.path, selectedBytes.map(byte => byte ^ 1));
      await expect(call('flow_take', { ...first.take, action: 'get' })).resolves.toMatchObject({ status: 'media_changed', hash });
      await expect(call('flow_take', { ...first.take, action: 'approve', assetId: unrelated }, page)).resolves.toMatchObject({ status: 'already_approved', hash });
      setGallery(tile({ assetId: assetTwo, bytes: selectedBytes }));
      await page.reload();
      const recovered = await call('flow_take', { ...first.take, action: 'approve', assetId: assetTwo }, page);
      expect(recovered).toMatchObject({ status: 'verified', hash });
      expect(fs.readFileSync(recovered.path)).toEqual(selectedBytes);
    } finally { await page.close(); }
  });

  it('labels uncorrelated thumbnail choices and requires matching bytes to recover against a changed token', async () => {
    const input = { ...await story(), shotId: 'first-shot', jobId: 'abcdef12' };
    const binding = resolveTakeBinding(input);
    saveTakePreparation(binding, { jobId: input.jobId, quantity: 1 });
    recordTakeConfirmation(binding, input.jobId, { jobId: '12345678', status: 'submission_unknown', mediaIds: [] });
    const { page, setGallery } = await fixture();
    try {
      const bytes = videoBytes('approved');
      setGallery(tile({ thumbnail: `https://flow-content.google/image/${unrelated}`, previewId: unrelated, title: 'Intended chart take', bytes }));
      await page.reload();
      const listed = await call('flow_take', { ...input, action: 'candidates' }, page);
      expect(listed.assets).toEqual([{ assetId: expect.stringMatching(/^thumbnail:/), title: 'Intended chart take', kind: 'video', identityKind: 'thumbnail-url', evidence: 'creator_selection_required' }]);
      const [candidate] = listed.assets;
      const approved = await call('flow_take', { ...input, action: 'approve', assetId: candidate.assetId }, page);
      expect(approved).toMatchObject({ status: 'verified', asset: { remoteMediaId: null }, evidence: 'creator_selected' });
      fs.unlinkSync(approved.path);
      setGallery(tile({ thumbnail: 'https://flow.google.com/asb/opaque-new', bytes: videoBytes('unrelated') }));
      await page.reload();
      await expect(call('flow_take', { ...input, action: 'get' })).resolves.toMatchObject({ status: 'media_missing', nextAction: expect.stringMatching(/SHA-256/) });
      const changed = await call('flow_take', { ...input, action: 'candidates' }, page);
      expect(changed.assets[0].assetId).not.toBe(candidate.assetId);
      await expect(call('flow_take', { ...input, action: 'approve', assetId: changed.assets[0].assetId }, page)).resolves.toMatchObject({ status: 'media_changed', hash: approved.hash });
      await expect(call('flow_take', { ...input, action: 'get' })).resolves.toMatchObject({ status: 'media_missing', hash: approved.hash });
    } finally { await page.close(); }
  });

  it('rejects an ungenerated source kind before opening Flow', async () => {
    const binding = await story();
    await expect(call('flow_generate_video', { ...binding, shotId: 'local-chart', prompt: 'Local artwork' }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS', details: { sourceKind: 'local_graphic', shotId: 'local-chart' } });
  });

  it('checks the story account and does not use a download menu that belongs to a different tile', async () => {
    const input = { ...await story(), shotId: 'first-shot', jobId: 'abcdef12' };
    const binding = resolveTakeBinding(input);
    saveTakePreparation(binding, { jobId: input.jobId, quantity: 1 });
    recordTakeConfirmation(binding, input.jobId, { jobId: '12345678', status: 'acknowledged', mediaIds: [assetOne] });
    const { page, setGallery } = await fixture();
    try {
      setGallery(`<flow-video-tile style="display:block" data-asset-id="${assetOne}">Intended take</flow-video-tile>
      <div role="menu"><button role="menuitem" onclick="window.unrelatedClicked=true">Download</button></div>`);
      await page.reload();
      const approve = () => call('flow_take', { ...input, action: 'approve', assetId: assetOne }, page);
      await page.locator('[data-account-email]').evaluate(element => element.dataset.accountEmail = 'other@example.com');
      await expect(approve()).rejects.toMatchObject({ code: 'ACCOUNT_MISMATCH' });
      await page.reload();
      await expect(approve()).resolves.toMatchObject({ status: 'not_downloaded' });
      expect(await page.evaluate(() => window.unrelatedClicked)).toBeUndefined();
    } finally { await page.close(); }
  });

  it('refuses paid confirmation without reserving credits when the live composer or story revision changes after prepare', async () => {
    const binding = await story();
    const { page, setSubmissions } = await fixture();
    try {
      setSubmissions([[assetOne, assetTwo]]);
      const prepared = await call('flow_generate_video', {
        ...binding, shotId: 'first-shot', prompt: 'Compare the bars', model, quantity: 2,
      }, page);
      expect(prepared.status).toBe('ready_for_confirmation');

      // Simulate the creator editing the prompt in Chrome between prepare and confirm.
      await page.locator('[contenteditable="true"]').evaluate((el) => {
        el.textContent = 'Edited prompt in Chrome after prepare';
      });
      await expect(call('flow_generate_confirm', { job_id: prepared.jobId, wait_ms: 1000 }, page))
        .rejects.toMatchObject({ code: 'MANUAL_VERIFICATION_REQUIRED', message: expect.stringMatching(/composer no longer matches/i) });
      expect(getReservedProjectCredits({ account, projectId: 'take-fixture' })).toBe(0);
      await expect(call('flow_take', { ...prepared.take, action: 'candidates' }, page))
        .resolves.toMatchObject({ status: 'preparation_only' });

      // Restore the prepared prompt, then advance the story revision before confirming.
      await page.locator('[contenteditable="true"]').evaluate((el) => {
        el.textContent = 'Compare the bars';
      });
      await call('flow_script_update', {
        scriptId: binding.scriptId, expectedRevision: 1, patch: { brief: { title: 'Revised before confirm' } },
      });
      await expect(call('flow_generate_confirm', { job_id: prepared.jobId, wait_ms: 1000 }, page))
        .rejects.toMatchObject({ code: 'STORAGE_CONFLICT', message: expect.stringMatching(/story revision changed/i) });
      expect(getReservedProjectCredits({ account, projectId: 'take-fixture' })).toBe(0);
    } finally { await page.close(); }
  });
});
