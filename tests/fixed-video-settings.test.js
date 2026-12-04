import { it, expect } from 'vitest';
import { chromium } from 'playwright';
import { configurePromptBar, readAuthoritativeSettings, setPromptBarModel } from '../src/browser/safe-actions.js';
import { classifyAppState } from '../src/browser/app-state.js';

it('verifies fixed Veo duration and quality from the owned composer without fake options', async () => {
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage();
    await page.setContent(`<div><textarea placeholder="What do you want to create?"></textarea>
      <button aria-pressed="false">Agent</button><button>Video · 720p · 8s crop_16_9 x1</button><button>Send</button></div>
      <div role="dialog"><button class="mat-mdc-menu-trigger">Veo 3.1 - Fast arrow_drop_down</button>
      <button>Video</button><button>16:9</button><button>x1</button><p>Generating will use 20 credits</p></div>
      <script>document.addEventListener('keydown', e=>{if(e.key==='Escape')document.querySelector('[role=dialog]').style.display='none';});</script>`);
    const results = await configurePromptBar(page, {quality:'720p',duration:'8s'});
    expect(results).toHaveLength(2);
    expect(results.every(r=>r.ok && r.verified && r.detail.includes('fixed'))).toBe(true);
  } finally { await browser.close(); }
}, 10000);

it('readAuthoritativeSettings ignores page header more_vert triggers and strips Leaving Dec 5 badges', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <header><button class="mat-mdc-menu-trigger">more_vert</button></header>
      <div><textarea placeholder="What do you want to create?"></textarea>
        <button aria-pressed="false">Agent</button>
        <button>Video · 720p · 8s crop_16_9 x1</button>
        <button>Send</button>
      </div>
      <div role="dialog">
        <button class="mat-mdc-menu-trigger">volume_upVeo 3.1 - Fast Leaving Dec 5 arrow_drop_down</button>
        <button aria-pressed="true">Video</button>
        <button aria-pressed="true">16:9</button>
        <button aria-pressed="true">x1</button>
        <p>Generating will use 12 credits</p>
      </div>
    `);
    const st = await readAuthoritativeSettings(page);
    expect(st.model).toBe('Veo 3.1 - Fast');
    expect(st.mode).toBe('video');
    expect(st.ratio).toBe('16:9');
    expect(st.quantity).toBe(1);
  } finally { await browser.close(); }
}, 10000);

it('setPromptBarModel selects dropdown options carrying Leaving Dec 5 deprecation suffixes', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div><textarea placeholder="What do you want to create?"></textarea>
        <button aria-pressed="false">Agent</button>
        <button>Video · 720p · 8s crop_16_9 x1</button>
      </div>
      <div role="dialog">
        <button id="modelRow" class="mat-mdc-menu-trigger">Omni 1.2 Flash arrow_drop_down</button>
        <button>Video</button><button>16:9</button><button>x1</button><p>Generating will use 12 credits</p>
      </div>
      <div id="menuPane" class="cdk-overlay-pane" style="display:none;position:fixed;top:10px;left:10px;width:220px;height:140px;">
        <flow-menu-item role="menuitem" style="display:block;width:200px;height:30px;">Omni 1.2 Flash</flow-menu-item>
        <flow-menu-item role="menuitem" style="display:block;width:200px;height:30px;">volume_upVeo 3.1 - Fast Leaving Dec 5</flow-menu-item>
      </div>
      <script>
        const row = document.getElementById('modelRow');
        const pane = document.getElementById('menuPane');
        row.addEventListener('click', () => { pane.style.display = 'block'; });
        pane.querySelectorAll('flow-menu-item').forEach((item) => {
          item.addEventListener('click', () => {
            row.textContent = item.textContent + ' arrow_drop_down';
            pane.style.display = 'none';
          });
        });
      </script>
    `);
    const res = await setPromptBarModel(page, 'Veo 3.1 - Fast');
    expect(res).toMatchObject({ ok: true, verified: true, kind: 'model', detail: 'Veo 3.1 - Fast' });
  } finally { await browser.close(); }
}, 15000);

it('recognizes the actual tools gallery without requiring an unrelated prompt editor', () => {
  const html = '<nav><a aria-current="page">Tools</a></nav><div class="applet-manager-content"><flow-applet-hero-banner><h1>Submit your tool</h1></flow-applet-hero-banner></div>';
  expect(classifyAppState({url:'https://flow.google.com/project/qa/tools',html})).toMatchObject({app:'ready',reason:'flow-tools-gallery'});
  expect(classifyAppState({url:'https://example.com/project/qa/tools',html}).app).not.toBe('ready');
  expect(classifyAppState({url:'https://flow.google.com/project/qa/tools',html:'<h1>Tools</h1>'}).app).not.toBe('ready');
});

it('controls a Length range slider in the settings panel for Omni 1.2 Flash and verifies read-back', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div><textarea placeholder="What do you want to create?"></textarea>
        <button aria-pressed="false">Agent</button>
        <button id="chip" aria-label="Settings trigger">Video · 720p · 8s crop_16_9 x1</button>
        <button>Send</button>
      </div>
      <div role="dialog" id="panel">
        <button class="mat-mdc-menu-trigger">Omni 1.2 Flash arrow_drop_down</button>
        <button aria-pressed="true">Video</button>
        <button>Frames</button><button aria-pressed="true">Ingredients</button>
        <button aria-pressed="true">16:9</button><button>9:16</button>
        <button>360p</button><button aria-pressed="true">720p</button>
        <div><span>Length</span><span id="lenLabel">8 Sec</span></div>
        <mat-slider style="display:block;width:200px;height:24px;">
          <input id="lenSlider" type="range" min="3" max="10" step="1" value="8" aria-valuenow="8" />
        </mat-slider>
        <button aria-pressed="true">x1</button><p>Generating will use 24 credits</p>
      </div>
      <script>
        const slider = document.getElementById('lenSlider');
        const label = document.getElementById('lenLabel');
        const chip = document.getElementById('chip');
        const panel = document.getElementById('panel');
        chip.addEventListener('click', () => { panel.style.display = 'block'; });
        const sync = () => {
          slider.setAttribute('aria-valuenow', slider.value);
          label.textContent = slider.value + ' Sec';
          chip.textContent = 'Video · 720p · ' + slider.value + 's crop_16_9 x1';
        };
        slider.addEventListener('input', sync);
        slider.addEventListener('change', sync);
        document.addEventListener('keydown', e => {
          if (e.key === 'Escape') panel.style.display = 'none';
        });
      </script>
    `);

    const down = await configurePromptBar(page, { duration: '4s' });
    expect(down).toEqual([{ ok: true, verified: true, kind: 'duration', detail: '4s (slider)' }]);
    expect(await readAuthoritativeSettings(page)).toMatchObject({ model: 'Omni 1.2 Flash', duration: '4s' });

    const five = await configurePromptBar(page, { duration: '5s' });
    expect(five).toEqual([{ ok: true, verified: true, kind: 'duration', detail: '5s (slider)' }]);

    const overMax = await configurePromptBar(page, { duration: '12s' });
    expect(overMax[0]).toMatchObject({ ok: false, verified: false, kind: 'duration' });
  } finally { await browser.close(); }
}, 15000);

it('rejects unsupported intermediate durations on a stepped/indexed ARIA slider', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div><textarea placeholder="What do you want to create?"></textarea>
        <button aria-pressed="false">Agent</button>
        <button id="chip" aria-label="Settings trigger">Video · 720p · 8s crop_16_9 x1</button>
      </div>
      <div role="dialog" id="panel">
        <button class="mat-mdc-menu-trigger">Omni 1.2 Flash arrow_drop_down</button>
        <button aria-pressed="true">Video</button><button aria-pressed="true">16:9</button>
        <div><span>Length</span><span id="lenLabel">8 Sec</span></div>
        <div id="ariaSlider" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="3" aria-valuenow="2"
             style="display:block;width:200px;height:20px;"></div>
        <button aria-pressed="true">x1</button><p>Generating will use 24 credits</p>
      </div>
      <script>
        const stops = [4, 6, 8, 10];
        let idx = 2;
        const el = document.getElementById('ariaSlider');
        const label = document.getElementById('lenLabel');
        const chip = document.getElementById('chip');
        const panel = document.getElementById('panel');
        chip.addEventListener('click', () => { panel.style.display = 'block'; });
        document.addEventListener('keydown', e => {
          if (e.key === 'Escape') panel.style.display = 'none';
        });
        el.addEventListener('keydown', e => {
          if (e.key === 'ArrowLeft' && idx > 0) idx--;
          else if (e.key === 'ArrowRight' && idx < stops.length - 1) idx++;
          else return;
          el.setAttribute('aria-valuenow', String(idx));
          label.textContent = stops[idx] + ' Sec';
          chip.textContent = 'Video · 720p · ' + stops[idx] + 's crop_16_9 x1';
        });
      </script>
    `);

    const valid = await configurePromptBar(page, { duration: '6s' });
    expect(valid).toEqual([{ ok: true, verified: true, kind: 'duration', detail: '6s (slider)' }]);

    const between = await configurePromptBar(page, { duration: '5s' });
    expect(between[0]).toMatchObject({ ok: false, verified: false, kind: 'duration', detail: expect.stringMatching(/not a supported step/i) });
  } finally { await browser.close(); }
}, 15000);
