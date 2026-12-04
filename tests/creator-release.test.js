import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { handleToolCall, TOOL_DEFINITIONS } from '../src/index.js';
import { withPage } from '../src/browser/session-scope.js';
import { jobQueue } from '../src/queue/job-queue.js';
import { REVIEW_DIMENSIONS } from '../src/media/video-reviewer.js';
import { closeLogger } from '../src/utils/logger.js';
import { assembleProduction, probeVideo } from '../scripts/assemble-video.mjs';
import { w00CloseBrowser, w00LaunchBrowser } from './helpers/w00-dom.js';

const run = promisify(execFile);
const ffmpeg = (args, options = {}) => run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], options);

const account = 'creator@example.com';
const projectId = 'bar-chart-lesson';
const projectUrl = `https://flow.google.com/project/${projectId}`;
const rpc = 'YhhmEf';
const cutawayAssetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const model = 'Veo 3.1 - Fast';

describe('Creator workflow release test (24s 3-shot chart explainer)', () => {
  let home;
  let workspace;
  let browser;

  beforeAll(async () => {
    browser = await w00LaunchBrowser();
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-creator-release-media-'));
  });

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-creator-release-home-'));
    vi.stubEnv('FLOW_HOME', home);
    jobQueue.reset();
  });

  afterEach(async () => {
    jobQueue.reset();
    await closeLogger();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  afterAll(async () => {
    await w00CloseBrowser();
    if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
  });

  async function call(tool, args, page) {
    const dispatch = () => handleToolCall(tool, args);
    const result = await (page ? withPage(page, dispatch) : dispatch());
    return JSON.parse(result.content[0].text);
  }

  async function audioRms(video, start, duration) {
    const { stdout } = await ffmpeg([
      '-ss', String(start), '-i', video, '-t', String(duration), '-map', '0:a:0', '-ac', '1',
      '-c:a', 'pcm_s16le', '-f', 's16le', '-',
    ], { encoding: 'buffer' });
    if (!stdout.length) return 0;
    let energy = 0;
    for (let pos = 0; pos < stdout.length; pos += 2) energy += (stdout.readInt16LE(pos) / 32768) ** 2;
    return Math.sqrt(energy / (stdout.length / 2));
  }

  async function grayFrame(video, frameIndex) {
    const { stdout } = await ffmpeg([
      '-i', video, '-vf', `select=eq(n\\,${frameIndex})`, '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
    ], { encoding: 'buffer' });
    expect(stdout).toHaveLength(180 * 320);
    return stdout;
  }

  function changedPixels(a, b, { x, y, width, height }, threshold = 32) {
    let changed = 0;
    for (let row = y; row < y + height; row++) {
      for (let col = x; col < x + width; col++) {
        const offset = row * 180 + col;
        if (Math.abs(a[offset] - b[offset]) > threshold) changed++;
      }
    }
    return changed;
  }

  it('opens the project, plans mixed media and claims, catches narration/fact errors, and exports the corrected 26s explainer', async () => {
    // 1. Prepare local 9:16 24fps media fixtures and a 26s narration with an audible marker at 25.8s.
    const titleClip = path.join(workspace, '01-title.mp4');
    const cutawaySource = path.join(workspace, '02-cutaway-fixture.mp4');
    const chartClip = path.join(workspace, '03-chart-bg.mp4');
    const narration = path.join(workspace, 'voiceover-26s.wav');
    const chartPng = path.join(workspace, 'approved-chart-8-12.png');
    const chartPgm = path.join(workspace, 'approved-chart.pgm');

    const eights = ['111', '101', '111', '101', '111'];
    const twelve = ['10111', '10001', '10111', '10100', '10111'];
    const pixels = Buffer.alloc(64 * 40);
    for (const [glyph, left] of [[eights, 10], [twelve, 38]]) {
      for (const [row, line] of glyph.entries()) {
        for (const [column, value] of [...line].entries()) {
          if (value === '1') pixels.writeUInt8(255, (10 + row) * 64 + left + column);
        }
      }
    }
    fs.writeFileSync(chartPgm, Buffer.concat([Buffer.from('P5\n64 40\n255\n'), pixels]));

    const tone = "aevalsrc='0.6*sin(2*PI*440*t)*(between(t,0.1,0.4)+between(t,25.75,25.95))':s=48000:d=26";
    await Promise.all([
      ffmpeg(['-f', 'lavfi', '-i', 'color=c=navy:s=180x320:r=24:d=8', '-pix_fmt', 'yuv420p', titleClip]),
      ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=180x320:r=24:d=8', '-pix_fmt', 'yuv420p', cutawaySource]),
      ffmpeg(['-f', 'lavfi', '-i', 'color=c=black:s=180x320:r=24:d=8', '-pix_fmt', 'yuv420p', chartClip]),
      ffmpeg(['-f', 'lavfi', '-i', tone, narration]),
      ffmpeg(['-i', chartPgm, '-frames:v', '1', '-update', '1', chartPng]),
    ]);
    const cutawayBytes = fs.readFileSync(cutawaySource);

    // 2. Open the right project from the Flow homepage picker and retrieve the approved cutaway take.
    const page = await browser.newPage();
    let story;
    let takeKeys;
    try {
      const pickerHtml = `<body><button aria-label="Google Account: ${account}">Account</button>
        <flow-projects-page><button class="new-project-button">New project</button>
        <flow-project-card><a href="/project/${projectId}">Open</a><span class="project-title-text">Bar Chart Lesson</span></flow-project-card>
        </flow-projects-page></body>`;
      const projectHtml = `<body><span data-account-email="${account}"></span><nav><a href="/">Projects</a></nav>
        <flow-base-prompt-box id="composer" style="display:block" data-account="${account}" data-project="${projectId}">
          <div contenteditable="true" aria-label="Video prompt"></div><div id="chips"></div><div id="slots"></div><div id="uploads"></div>
          <button aria-label="Settings trigger" onclick="openPanel()">Video 720p 8s 9:16 x1</button>
          <button aria-label="Add ingredients to the prompt box">Add ingredients</button>
          <button class="agent-mode-chip" aria-pressed="false">Agent</button><button aria-label="Generate" onclick="submitFixture()">Generate</button>
        </flow-base-prompt-box>
        <div role="dialog" id="panel"><button class="mat-mdc-menu-trigger">${model} arrow_drop_down</button>
          <button>Image</button><button aria-pressed="true">Video</button><button aria-pressed="true">9:16</button>
          <button aria-pressed="true">x1</button><button aria-pressed="true">8s</button><button aria-pressed="true">720p</button>
          <p>Generating will use 10 credits total</p>
        </div>
        <main><flow-video-tile style="display:block" data-asset-id="${cutawayAssetId}" data-title="Cutaway comparison">
          <button aria-label="Download" onclick="const a=document.createElement('a');a.href='data:video/mp4;base64,${cutawayBytes.toString('base64')}';a.download='cutaway.mp4';a.click()">Download</button>
        </flow-video-tile></main>
        <script>
          const panel=document.getElementById('panel');const markup=panel.innerHTML;
          function openPanel(){panel.innerHTML=markup;panel.style.display='block'}
          document.addEventListener('keydown',e=>{if(e.key==='Escape'){panel.innerHTML='';panel.style.display='none'}});
          function submitFixture(){const prompt=document.querySelector('[contenteditable]').textContent;const calls=JSON.stringify([[['${rpc}',JSON.stringify([prompt]),null,'generic']]]);return fetch('/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=${rpc}',{method:'POST',body:new URLSearchParams({'f.req':calls})});}
        </script></body>`;

      await page.route('https://flow.google.com/**', (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('rpcids') === rpc) {
          const body = [['wrb.fr', rpc, JSON.stringify([null, null, null, [[cutawayAssetId, projectId, null, 'pending']]])]];
          return route.fulfill({ contentType: 'text/plain', body: JSON.stringify(body) });
        }
        return route.fulfill({ contentType: 'text/html', body: url.pathname.startsWith('/project/') ? projectHtml : pickerHtml });
      });

      const openedHome = await call('flow_open', { url: 'https://flow.google.com/', waitFor: 0 }, page);
      expect(openedHome).toMatchObject({
        status: 'connected',
        surface: 'project_picker',
        projects: [{ name: 'Bar Chart Lesson', url: projectUrl }],
      });
      const openedProject = await call('flow_open', { url: openedHome.projects[0].url, waitFor: 0 }, page);
      expect(openedProject).toMatchObject({ status: 'connected', url: projectUrl });

      // 3. Create the 3-shot story from the advertised flow_script_create schema.
      const createDef = TOOL_DEFINITIONS.find((d) => d.name === 'flow_script_create');
      expect(createDef.inputSchema.required).toEqual(['brief', 'bible', 'scenes', 'shots']);
      story = await call('flow_script_create', {
        scriptId: 'chart-explainer-24s',
        binding: { accountKey: account, projectId },
        brief: { title: 'How to read a bar chart', aspectRatio: '9:16', fps: 24, targetDurationSec: 24 },
        bible: { locations: [{ id: 'studio' }] },
        scenes: [{ id: 'explainer', locationId: 'studio' }],
        claims: [{
          id: 'group-comparison',
          statement: 'Group A has 8 and Group B has 12, so Group B has four more.',
          source: { reference: 'survey-results.csv', locator: 'Row 2, Group A vs Group B', version: 'v1' },
          reviewState: 'approved',
        }],
        shots: [
          { id: 'title-card', sceneId: 'explainer', plannedSourceFrames: 192, sourceKind: 'supplied_still' },
          { id: 'cutaway', sceneId: 'explainer', plannedSourceFrames: 192, sourceKind: 'generated_video' },
          {
            id: 'chart-takeaway',
            sceneId: 'explainer',
            plannedSourceFrames: 192,
            sourceKind: 'local_graphic',
            claimUses: [
              { id: 'chart-values', kind: 'label', text: '8 and 12', claimIds: ['group-comparison'], reviewState: 'approved' },
              { id: 'takeaway-voice', kind: 'narration', text: 'The second group has four more.', claimIds: ['group-comparison'], reviewState: 'approved' },
              { id: 'takeaway-caption', kind: 'caption', text: 'The second group has four more.', claimIds: ['group-comparison'], reviewState: 'approved' },
            ],
          },
        ],
      });
      expect(story.timeline).toMatchObject({ totalDurationSec: 24 });
      expect(story.budget.estimatedRequiredCredits).toBe(10);
      expect(story.provenance.sourceList).toEqual([
        expect.stringContaining('survey-results.csv, Row 2, Group A vs Group B [v1]'),
      ]);

      // Prepare, confirm, approve, and retrieve the generated cutaway shot via flow_take.
      const prepared = await call('flow_generate_video', {
        scriptId: story.scriptId,
        revisionId: story.story.revisionId,
        shotId: 'cutaway',
        prompt: 'Presenter compares two bar heights on a clean board.',
        model,
        ratio: '9:16',
        duration: '8s',
        quantity: 1,
      }, page);
      expect(prepared.status).toBe('ready_for_confirmation');
      const confirmed = await call('flow_generate_confirm', { job_id: prepared.jobId, wait_ms: 1000 }, page);
      expect(confirmed.take.mediaIds).toEqual([cutawayAssetId]);

      const candidates = await call('flow_take', { ...prepared.take, action: 'candidates' }, page);
      expect(candidates.assets[0]).toMatchObject({ assetId: cutawayAssetId, evidence: 'submission_media_id' });
      const approved = await call('flow_take', { ...prepared.take, action: 'approve', assetId: cutawayAssetId }, page);
      expect(approved).toMatchObject({
        status: 'verified',
        hash: createHash('sha256').update(cutawayBytes).digest('hex'),
      });
      takeKeys = prepared.take;
    } finally {
      await page.close();
    }

    const retrievedTake = await call('flow_take', { ...takeKeys, action: 'get' });
    expect(retrievedTake.status).toBe('verified');

    // 4. Deliberate Error #1: 26s voiceover on the 24s edit fails default assembly before writing output.
    const output = path.join(workspace, 'explainer-final.mp4');
    const subtitles = path.join(workspace, 'explainer-final.vtt');
    const preview = path.join(workspace, 'explainer-final.caption-preview.mp4');
    const reportPath = path.join(workspace, 'explainer-report.json');
    const manifestBase = {
      inputs: [
        { id: 'title-card', path: titleClip },
        { id: 'cutaway', path: retrievedTake.path },
        { id: 'chart-takeaway', path: chartClip },
      ],
      width: 180,
      height: 320,
      fps: 24,
      narration,
      captions: {
        path: subtitles,
        preview,
        position: { x: 0.5, y: 0.9 },
        cues: [{
          id: 'takeaway-caption',
          clipId: 'chart-takeaway',
          startSec: 0,
          endSec: 8,
          text: 'The second group has four more.',
          claimIds: ['group-comparison'],
        }],
      },
      overlays: [{
        id: 'approved-chart',
        clipId: 'chart-takeaway',
        startSec: 0,
        endSec: 8,
        path: chartPng,
        x: 26,
        y: 36,
        width: 128,
        height: 80,
        claimIds: ['group-comparison'],
      }],
    };
    await expect(assembleProduction({ ...manifestBase, output })).rejects.toThrow(/2\.000 s of narration extends beyond the picture/);
    expect(fs.existsSync(output)).toBe(false);

    // 5. Deliberate Error #2: caption says 80 instead of 8 receives factual correction outcome, then clears after fix.
    const dimensions = Object.fromEntries(REVIEW_DIMENSIONS.map((d) => [d, 10]));
    const badFinding = { severity: 'CRITICAL', description: 'Caption says 80 when the approved chart says 8.' };
    const flagged = await call('flow_review_video', { shotId: 'chart-takeaway', dimensions, findings: [badFinding] });
    expect(flagged).toMatchObject({
      overallScore: 10,
      visualVerdict: 'excellent',
      verdict: 'needs_factual_correction',
      corrections: [{ track: 'caption', observed: '80', expected: '8' }],
    });
    const cleared = await call('flow_review_video', {
      shotId: 'chart-takeaway',
      dimensions,
      findings: [{ ...badFinding, status: 'verified_corrected' }],
    });
    expect(cleared).toMatchObject({ verdict: 'excellent', editorialDecision: 'no_open_factual_findings', corrections: [] });

    // 6. Export with extend-still and inspect final frame, 25.8s audio marker, WebVTT cue at 16s, burn-in preview, and source list.
    const report = await assembleProduction({ ...manifestBase, narrationOverrun: 'extend-still', output, report: reportPath });
    expect(report.audioStrategy.narration).toMatchObject({
      treatment: 'extend-still',
      overrunSec: 2,
      extendedSec: 2,
      narrationUsedSec: 26,
    });
    expect(report.verification).toMatchObject({ expectedDurationSec: 26, audioDurationMatch: true });
    expect((await probeVideo(output)).durationSec).toBeCloseTo(26, 1);
    expect(await audioRms(output, 25.78, 0.12)).toBeGreaterThan(0.25);

    const vtt = fs.readFileSync(subtitles, 'utf8');
    expect(vtt).toContain('00:00:16.000 --> 00:00:24.000');
    expect(vtt).toContain('The second group has four more.');
    expect(vtt).toContain('"claimIds":["group-comparison"]');

    // Compare frame before chart (15s = frame 360), held extension frame (25.5s = frame 612), and preview frame (16.5s = frame 396).
    const [beforeChart, heldChart, previewChart] = await Promise.all([
      grayFrame(output, 360),
      grayFrame(output, 612),
      grayFrame(preview, 396),
    ]);
    for (const x of [44, 100]) {
      const glyphArea = { x, y: 54, width: 14, height: 14 };
      expect(changedPixels(beforeChart, heldChart, glyphArea)).toBeGreaterThan(25);
      expect(changedPixels(heldChart, previewChart, glyphArea)).toBeLessThan(4);
    }
    const lowerThird = { x: 0, y: 250, width: 180, height: 65 };
    expect(changedPixels(heldChart, previewChart, lowerThird)).toBeGreaterThan(200);
    expect(story.provenance.sourceList[0]).toContain('survey-results.csv');
  }, 90000);
});
