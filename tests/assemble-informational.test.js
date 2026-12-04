import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assembleProduction, probeVideo } from '../scripts/assemble-video.mjs';

const run = promisify(execFile);
const cliPath = path.resolve('scripts', 'assemble-video.mjs');
const ffmpeg = (args, options = {}) => run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], options);
const editCli = (...args) => run(process.execPath, [cliPath, ...args]);
const chartFilename = "approved chart [8,12] 100% 'v1'.png";

describe('Informational video assembly CLI', () => {
  let temp;
  let picture;
  let voice;
  let shortVoice;
  let matchingMp3;
  let blackClip;

  beforeAll(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "flow edit [test], it's 100%-"));
    picture = path.join(temp, 'picture.mp4');
    blackClip = path.join(temp, 'cutaway.mp4');
    voice = path.join(temp, 'voice.wav');
    shortVoice = path.join(temp, 'short voice.wav');
    matchingMp3 = path.join(temp, 'matching narration.mp3');
    const tone = "aevalsrc='0.6*sin(2*PI*440*t)*(between(t,0.1,0.4)+between(t,5.75,5.95))':s=48000:d=6";
    const art = path.join(temp, chartFilename);
    const sourceImage = path.join(temp, 'digits.pgm');
    // White glyphs with a wide gap on a black chart card.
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
    fs.writeFileSync(sourceImage, Buffer.concat([Buffer.from('P5\n64 40\n255\n'), pixels]));
    await Promise.all([
      ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=180x320:r=24:d=4', '-pix_fmt', 'yuv420p', picture]),
      ffmpeg(['-f', 'lavfi', '-i', 'color=c=black:s=180x320:r=24:d=4', '-pix_fmt', 'yuv420p', blackClip]),
      ffmpeg(['-f', 'lavfi', '-i', tone, voice]),
      ffmpeg(['-f', 'lavfi', '-i', tone, '-t', '2', shortVoice]),
      ffmpeg(['-f', 'lavfi', '-i', tone, '-t', '4', '-c:a', 'libmp3lame', matchingMp3]),
      ffmpeg(['-i', sourceImage, '-frames:v', '1', '-update', '1', art]),
    ]);
  }, 60000);

  afterAll(() => {
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  });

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

  async function grayFrame(video, n) {
    const { stdout } = await ffmpeg([
      '-i', video, '-vf', `select=eq(n\\,${n})`, '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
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

  it('rejects overrun by default before touching a previous delivery', async () => {
    const output = path.join(temp, 'prior.mp4');
    fs.writeFileSync(output, 'previous delivery');
    await expect(editCli('--inputs', picture, '--output', output, '--narration', voice))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/2\.000 s of narration extends beyond the picture.*4\.000 s.*6\.000 s.*extend-still or trim/) });
    expect(fs.readFileSync(output, 'utf8')).toBe('previous delivery');
  }, 60000);

  it('extends the last picture frame and retains the audible marker, or trims only on explicit request', async () => {
    const extended = path.join(temp, 'extended.mp4');
    const trimmed = path.join(temp, 'trimmed.mp4');
    const extendedReport = path.join(temp, 'extended.json');
    const trimmedReport = path.join(temp, 'trimmed.json');
    const holdEdit = path.join(temp, 'hold.json');
    fs.writeFileSync(holdEdit, JSON.stringify({
      clips: [{ path: path.basename(picture), id: 'chart' }],
      overlays: [{ clipId: 'chart', path: chartFilename, x: 30, y: 45, startSec: 3, endSec: 4 }],
    }));
    await editCli('--manifest', holdEdit, '--output', extended, '--narration', voice,
      '--narration-overrun', 'extend-still', '--report', extendedReport);
    await editCli('--inputs', picture, '--output', trimmed, '--narration', voice,
      '--narration-overrun', 'trim', '--report', trimmedReport);
    const extendedEdit = JSON.parse(fs.readFileSync(extendedReport));
    const trimmedEdit = JSON.parse(fs.readFileSync(trimmedReport));
    expect(extendedEdit.audioStrategy.narration).toMatchObject({
      treatment: 'extend-still', extendedSec: 2, trimmedSec: 0, overrunSec: 2, narrationUsedSec: 6,
    });
    expect(trimmedEdit.audioStrategy.narration).toMatchObject({
      treatment: 'trim', extendedSec: 0, trimmedSec: 2, overrunSec: 2, narrationUsedSec: 4,
    });
    expect(extendedEdit.verification).toMatchObject({ expectedDurationSec: 6, audioDurationMatch: true });
    expect(extendedEdit.overlays[0]).toMatchObject({ startFrame: 72, endFrame: 144 });
    expect(trimmedEdit.verification).toMatchObject({ expectedDurationSec: 4, audioDurationMatch: true });
    expect((await probeVideo(extended)).audioDurationSec).toBeCloseTo(6, 2);
    expect((await probeVideo(trimmed)).audioDurationSec).toBeCloseTo(4, 2);
    expect(await audioRms(extended, 5.78, 0.12)).toBeGreaterThan(0.25);
    expect(await audioRms(trimmed, 5.78, 0.12)).toBe(0);
    const final = await grayFrame(extended, 139);
    const lastOriginal = await grayFrame(extended, 95);
    expect(changedPixels(final, lastOriginal, { x: 0, y: 0, width: 180, height: 320 })).toBeLessThan(20);
  }, 60000);

  it('retains intentional silence after a short narration', async () => {
    const output = path.join(temp, 'short.mp4');
    const report = await assembleProduction({ inputs: [picture], narration: shortVoice, output });
    expect(report.audioStrategy.narration).toMatchObject({
      treatment: 'fits', narrationEndSec: 2, overrunSec: 0, postNarrationSec: 2,
    });
    expect(report.verification.audioDurationMatch).toBe(true);
    expect(await audioRms(output, 0.2, 0.1)).toBeGreaterThan(0.25);
    expect(await audioRms(output, 3, 0.3)).toBeLessThan(0.0001);
  }, 60000);

  it('uses playable narration duration when an MP3 has encoder delay and padding', async () => {
    const output = path.join(temp, 'mp3 narration.mp4');
    const report = await assembleProduction({ inputs: [picture], narration: matchingMp3, output });
    expect(report.audioStrategy.narration).toMatchObject({
      treatment: 'fits', narrationEndSec: 4, overrunSec: 0,
    });
    expect(report.verification).toMatchObject({ durationMatch: true, audioDurationMatch: true });
  }, 60000);

  it('exports editable cues and positions burn-in away from approved artwork through a trim and crossfade', async () => {
    const folder = path.join(temp, 'edit');
    fs.mkdirSync(folder);
    const manifestPath = path.join(folder, 'cut.json');
    const text = 'four more';
    const manifest = {
      output: 'delivery.mp4',
      report: 'assembly.json',
      transition: 'xfade',
      xfadeDuration: 0.5,
      clips: [
        { id: 'intro', path: '../picture.mp4', durationSec: 3 },
        { id: 'compare', path: '../cutaway.mp4' },
      ],
      captions: {
        position: { x: 0.5, y: 0.9 },
        preview: true,
        cues: [{ id: 'takeaway-caption', clipId: 'compare', startSec: 1, endSec: 3, text, claimIds: ['values'] }],
      },
      overlays: [{
        id: 'approved-chart', clipId: 'compare', startSec: 1, endSec: 3,
        path: `../${chartFilename}`, x: 26, y: 36, width: 128, height: 80, claimIds: ['values'],
      }],
    };
    const write = () => fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const subtitle = path.join(folder, 'delivery.vtt');
    const preview = path.join(folder, 'delivery.caption-preview.mp4');
    const output = path.join(folder, 'delivery.mp4');
    write();
    await editCli('--manifest', manifestPath);
    expect(fs.readFileSync(subtitle, 'utf8')).toContain('00:00:03.500 --> 00:00:05.500');
    manifest.clips[0].durationSec = 2;
    manifest.captions.cues[0].text = "four additional responses (8 < 12)\n100% 'exact'";
    write();
    await editCli('--manifest', manifestPath);
    const vtt = fs.readFileSync(subtitle, 'utf8');
    expect(vtt).toContain('NOTE\n{"id":"takeaway-caption","claimIds":["values"]}\n');
    expect(vtt).toContain("00:00:02.500 --> 00:00:04.500 line:90%,center position:50%,center align:center\nfour additional responses (8 &lt; 12)\n100% 'exact'");
    expect(vtt).not.toContain(text);
    const report = JSON.parse(fs.readFileSync(path.join(folder, 'assembly.json')));
    expect(report.captions.cues[0]).toMatchObject({ id: 'takeaway-caption', claimIds: ['values'], startFrame: 60, endFrame: 108 });
    expect(report.overlays[0]).toMatchObject({ id: 'approved-chart', claimIds: ['values'], startFrame: 60, endFrame: 108 });
    const [before, artwork, captioned, after] = await Promise.all([
      grayFrame(output, 59), grayFrame(output, 60), grayFrame(preview, 60), grayFrame(preview, 108),
    ]);
    for (const x of [44, 100]) {
      const glyphArea = { x, y: 54, width: 14, height: 14 };
      expect(changedPixels(before, artwork, glyphArea)).toBeGreaterThan(25);
      expect(changedPixels(artwork, captioned, glyphArea)).toBeLessThan(4);
      expect(changedPixels(before, after, glyphArea)).toBeLessThan(4);
    }
    const lowerThird = { x: 0, y: 250, width: 180, height: 65 };
    expect(changedPixels(artwork, captioned, lowerThird)).toBeGreaterThan(200);
    expect(changedPixels(before, after, lowerThird)).toBeLessThan(4);
  }, 60000);

  it('preserves previous outputs when later publication finds an invalid destination', async () => {
    const output = path.join(temp, 'publication.mp4');
    const subtitle = path.join(temp, 'publication.vtt');
    const report = path.join(temp, 'invalid report target');
    fs.writeFileSync(output, 'previous movie');
    fs.writeFileSync(subtitle, 'previous captions');
    fs.mkdirSync(report);
    await expect(assembleProduction({
      inputs: [{ path: picture, durationSec: 0.5 }], output, report,
      captions: { path: subtitle, cues: [{ startSec: 0, endSec: 0.5, text: 'Updated' }] },
    })).rejects.toThrow(/Assembly destination is not a file/);
    expect(fs.readFileSync(output, 'utf8')).toBe('previous movie');
    expect(fs.readFileSync(subtitle, 'utf8')).toBe('previous captions');
    expect(fs.readdirSync(temp).filter((name) => name.startsWith('.assembly-') || name.endsWith('.assembly-lock'))).toEqual([]);
  }, 60000);
});
