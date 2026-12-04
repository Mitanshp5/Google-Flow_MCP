import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

function captionPosition(position, fallback = { x: 0.5, y: 0.9 }) {
  const value = position === undefined ? fallback : { ...fallback, ...position };
  if ([value.x, value.y].some((axis) => !Number.isFinite(axis) || axis < 0 || axis > 1)) {
    throw new Error('Caption position x and y must be fractions between 0 and 1');
  }
  return value;
}

function resolveTiming(item, label, edit, durationFrames) {
  const { startSec, endSec, clipId } = item;
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || startSec >= endSec) {
    throw new Error(`${label} requires 0 <= startSec < endSec`);
  }
  const clip = clipId === undefined ? null : edit.clips.find((entry) => entry.id === clipId);
  if (clipId !== undefined && !clip) throw new Error(`${label} references unknown clipId ${clipId}`);

  const fps = edit.fps;
  const limit = clip?.durationSec ?? durationFrames / fps;
  if (endSec > limit + 0.000001) throw new Error(`${label} ends beyond its ${clip ? 'source clip' : 'final edit'}`);
  const boundary = (seconds) => Math.ceil(seconds * fps - 0.000001);
  const startFrame = clip
    ? clip.startFrame + Math.max(0, boundary(startSec - clip.effectiveSkipLeadSec))
    : boundary(startSec);
  const endFrame = clip
    ? Math.min(clip.endFrame, clip.startFrame + boundary(endSec - clip.effectiveSkipLeadSec))
    : Math.min(durationFrames, boundary(endSec));
  if (startFrame >= endFrame) return null;
  return { startFrame, endFrame, startSec: startFrame / fps, endSec: endFrame / fps };
}

function resolveTrack(items, label, edit, durationFrames, parseItem) {
  if (!Array.isArray(items)) throw new Error(`${label} must be an array`);
  const omitted = [];
  const track = [];
  for (const [index, item] of items.entries()) {
    const itemLabel = `${label} ${index + 1}`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${itemLabel} must be an object`);
    }
    if (item.id !== undefined && (typeof item.id !== 'string' || !item.id.trim())) {
      throw new Error(`${itemLabel} id must be a non-empty string`);
    }
    if (item.claimIds !== undefined && (!Array.isArray(item.claimIds)
      || item.claimIds.some((id) => typeof id !== 'string' || !id.trim()))) {
      throw new Error(`${itemLabel} claimIds must contain non-empty strings`);
    }
    const parsed = parseItem(item, itemLabel);
    const timing = resolveTiming(item, itemLabel, edit, durationFrames);
    const provenance = { id: item.id, clipId: item.clipId, claimIds: item.claimIds };
    if (timing) {
      track.push({ ...provenance, ...parsed, ...timing });
    } else {
      omitted.push({ ...provenance, index: index + 1, reason: 'NO_VISIBLE_FRAMES' });
    }
  }
  return { track, omitted };
}

export function planOverlays(options, edit, durationFrames, outputPath) {
  const parsedOutput = path.parse(outputPath);
  const sibling = (suffix) => path.join(parsedOutput.dir, parsedOutput.name + suffix);
  const art = resolveTrack(options.overlays ?? [], 'Overlay', edit, durationFrames, (item, label) => {
    if (typeof item.path !== 'string' || !/\.(png|jpe?g|webp)$/i.test(item.path)) {
      throw new Error(`${label} path must name a PNG, JPEG, or WebP still`);
    }
    const source = path.resolve(item.path);
    if (!fs.statSync(source, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`${label} artwork not found: ${source}`);
    }
    const { x = 0, y = 0, width, height } = item;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= edit.width || y >= edit.height) {
      throw new Error(`${label} x and y must be pixels within the output frame`);
    }
    if ((width !== undefined || height !== undefined)
      && (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
        || width > edit.width - x || height > edit.height - y)) {
      throw new Error(`${label} width and height must both fit inside the output frame`);
    }
    return { path: source, x, y, width, height };
  });
  for (const asset of art.track) {
    if (durationFrames > edit.frames && asset.endFrame === edit.frames) {
      // Artwork visible on the last picture frame remains part of the held still.
      asset.endFrame = durationFrames;
      asset.endSec = durationFrames / edit.fps;
    }
  }

  let captionTrack = null;
  if (options.captions !== undefined) {
    const optionsForCaptions = options.captions;
    if (!optionsForCaptions || typeof optionsForCaptions !== 'object' || Array.isArray(optionsForCaptions)) {
      throw new Error('captions must be an object containing a cues array');
    }
    const position = captionPosition(optionsForCaptions.position);
    const cues = resolveTrack(optionsForCaptions.cues, 'Caption cue', edit, durationFrames, (item, label) => {
      if (typeof item.text !== 'string' || !item.text.trim() || item.text.includes('\0')) {
        throw new Error(`${label} requires non-empty text`);
      }
      const text = item.text.replace(/\r\n?/g, '\n').split('\n').filter((line) => line.trim()).join('\n');
      return { text, position: captionPosition(item.position, position) };
    });
    const subtitle = optionsForCaptions.path ?? sibling('.vtt');
    if (typeof subtitle !== 'string' || !/\.vtt$/i.test(subtitle)) {
      throw new Error('Caption output path must end in .vtt');
    }
    const preview = optionsForCaptions.preview;
    if (preview !== undefined && typeof preview !== 'boolean' && (typeof preview !== 'string' || !/\.mp4$/i.test(preview))) {
      throw new Error('Caption preview must be a boolean or an .mp4 output path');
    }
    const fontPath = optionsForCaptions.fontPath;
    if (fontPath !== undefined && (typeof fontPath !== 'string'
      || !fs.statSync(path.resolve(fontPath), { throwIfNoEntry: false })?.isFile())) {
      throw new Error('Caption fontPath must reference an existing font file');
    }
    captionTrack = {
      path: path.resolve(subtitle),
      previewPath: preview ? path.resolve(preview === true ? sibling('.caption-preview.mp4') : preview) : null,
      fontPath: fontPath === undefined ? undefined : path.resolve(fontPath),
      cues: cues.track.sort((a, b) => a.startFrame - b.startFrame),
      omitted: cues.omitted,
    };
  }
  return { art, captions: captionTrack };
}

function vttTime(seconds) {
  const ms = Math.round(seconds * 1000);
  return [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
    .map((value) => String(value).padStart(2, '0')).join(':') + '.' + String(ms % 1000).padStart(3, '0');
}

export function writeWebVtt(filePath, cues) {
  const blocks = cues.map((cue) => {
    const { x, y } = cue.position;
    const text = cue.text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const link = cue.id || cue.claimIds?.length
      ? `NOTE\n${JSON.stringify({ id: cue.id, claimIds: cue.claimIds }).replaceAll('>', '\\u003e')}\n\n`
      : '';
    return `${link}${vttTime(cue.startSec)} --> ${vttTime(cue.endSec)} line:${+(y * 100).toFixed(4)}%,center position:${+(x * 100).toFixed(4)}%,center align:center\n${text}`;
  });
  fs.writeFileSync(filePath, 'WEBVTT\n\n' + blocks.join('\n\n') + '\n', 'utf8');
}

function enable({ startFrame, endFrame }) {
  return `enable='gte(n,${startFrame})*lt(n,${endFrame})'`;
}

async function stageCaptionFont(workDir, supplied) {
  const systemFonts = process.platform === 'win32'
    ? [path.join(process.env.WINDIR ?? process.env.SystemRoot ?? 'C:\\Windows', 'Fonts', 'arial.ttf')]
    : [
        '/System/Library/Fonts/Supplemental/Arial.ttf',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
        '/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf',
        '/usr/share/fonts/TTF/DejaVuSans.ttf',
      ];
  let font = supplied ?? systemFonts.find((file) => fs.existsSync(file));
  if (!font && process.platform !== 'win32') {
    try {
      const { stdout } = await run('fc-match', ['-f', '%{file}', 'sans-serif']);
      font = stdout.trim();
    } catch { /* The manifest can provide a font on systems without fc-match. */ }
  }
  if (!font) throw new Error('No system caption font found. Set captions.fontPath in the manifest.');
  const name = 'caption-font.ttf';
  fs.copyFileSync(font, path.join(workDir, name));
  return name;
}

export async function renderLayers(video, target, workDir, edit, { art = [], cues = [], fontPath }) {
  const args = ['-hide_banner', '-loglevel', 'error', '-xerror', '-y', '-i', video];
  const filters = [];
  let picture = '[0:v:0]';
  for (const [index, asset] of art.entries()) {
    args.push('-f', 'image2', '-pattern_type', 'none', '-i', asset.path);
    const input = `[art${index}]`;
    const output = `[painted${index}]`;
    const width = asset.width ?? `'min(iw,${edit.width - asset.x})'`;
    const height = asset.height ?? `'min(ih,${edit.height - asset.y})'`;
    filters.push(`[${index + 1}:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease,setsar=1${input}`);
    filters.push(`${picture}${input}overlay=x=${asset.x}:y=${asset.y}:eof_action=repeat:${enable(asset)}${output}`);
    picture = output;
  }
  const font = cues.length ? await stageCaptionFont(workDir, fontPath) : null;
  for (const [index, cue] of cues.entries()) {
    const textFile = `cue-${index}.txt`;
    fs.writeFileSync(path.join(workDir, textFile), cue.text, 'utf8');
    const { x, y } = cue.position;
    const output = `[captioned${index}]`;
    const margin = Math.max(2, Math.round(Math.min(edit.width, edit.height) * 0.025));
    const size = Math.max(10, Math.round(Math.min(edit.width, edit.height) * 0.055));
    filters.push(
      `${picture}drawtext=fontfile=${font}:textfile=${textFile}:expansion=none:fontcolor=white:fontsize=${size}:` +
      `box=1:boxcolor=black@0.85:boxborderw=${Math.max(2, Math.round(size * 0.2))}:` +
      `x='max(${margin},min(w-tw-${margin},w*${x}-tw/2))':` +
      `y='max(${margin},min(h-th-${margin},h*${y}-th/2))':${enable(cue)}${output}`
    );
    picture = output;
  }
  if (filters.length) {
    const script = 'layers.ffgraph';
    fs.writeFileSync(path.join(workDir, script), filters.join(';'), 'utf8');
    args.push(
      '-filter_complex_threads', '1', '-filter_complex_script', script, '-map', picture,
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p'
    );
  } else {
    args.push('-map', '0:v:0', '-c:v', 'copy');
  }
  args.push('-map', '0:a:0?', '-c:a', 'copy', '-movflags', '+faststart', target);
  await run('ffmpeg', args, { cwd: workDir });
}

// Reserve every destination during publication and restore prior outputs if a rename fails.
export function publishAssembly(entries) {
  const locks = [];
  const prepared = [];
  const published = [];
  try {
    for (const [source, destination] of entries) {
      const dir = path.dirname(destination);
      fs.mkdirSync(dir, { recursive: true });
      const lock = path.join(dir, `.${path.basename(destination)}.assembly-lock`);
      const fd = fs.openSync(lock, 'wx');
      locks.push(lock);
      fs.closeSync(fd);
      const stage = fs.mkdtempSync(path.join(dir, '.assembly-publish-'));
      const item = { stage, destination, next: path.join(stage, 'next'), backup: path.join(stage, 'previous') };
      prepared.push(item);
      fs.copyFileSync(source, item.next);
      item.existed = fs.existsSync(destination);
      if (item.existed) {
        if (!fs.lstatSync(destination).isFile()) throw new Error(`Assembly destination is not a file: ${destination}`);
        fs.copyFileSync(destination, item.backup);
      }
    }
    for (const item of prepared) {
      fs.renameSync(item.next, item.destination);
      published.push(item);
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const item of published.reverse()) {
      try {
        if (item.existed) fs.renameSync(item.backup, item.destination);
        else fs.unlinkSync(item.destination);
      } catch (rollbackError) {
        item.keep = true;
        rollbackErrors.push(`${item.destination}: ${rollbackError.message}. Staging retained at ${item.stage}`);
      }
    }
    if (rollbackErrors.length) error.message += ` Assembly rollback failed for ${rollbackErrors.join(' | ')}`;
    throw error;
  } finally {
    for (const item of prepared) {
      if (!item.keep) fs.rmSync(item.stage, { recursive: true, force: true });
    }
    for (const lock of locks) fs.unlinkSync(lock);
  }
}
