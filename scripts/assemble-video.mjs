/**
 * Cross-platform media assembly and frame extraction script for Google Flow MCP.
 *
 * Capabilities:
 * 1. Probes source video clips using ffprobe (resolution, duration, fps, streams).
 * 2. Robustly extracts the true last frame of clips (for chain continuity) with fallback strategies.
 * 3. Normalizes and concatenates source clips into a delivery MP4 (H.264 / AAC).
 * 4. Verifies the concatenated output with ffprobe.
 * 5. Generates a structured JSON assembly manifest / report.
 *
 * Usage:
 *   node scripts/assemble-video.mjs --inputs clip1.mp4 clip2.mp4 clip3.mp4 --output final.mp4 --extract-frames
 *   node scripts/assemble-video.mjs --manifest shot-plan.json --output final.mp4
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planOverlays, renderLayers, writeWebVtt, publishAssembly } from './assembly-layers.mjs';

const execFileAsync = promisify(execFile);
const audioRate = 48000;
const audioToleranceSec = (1024 + 1) / audioRate;
const audioFormatFilter = `aformat=sample_rates=${audioRate}:channel_layouts=stereo,asetpts=PTS-STARTPTS`;

async function probeStreams(abs) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error', '-show_format', '-show_streams', '-of', 'json', abs,
  ]);
  return JSON.parse(stdout);
}

function streamDuration(stream, fallback) {
  for (const candidate of [stream?.duration, fallback]) {
    const number = Number(candidate);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return null;
}

export async function checkFFmpegTools() {
  const tools = { ffmpeg: false, ffprobe: false, versions: {} };
  try {
    const { stdout: ffprobeOut } = await execFileAsync('ffprobe', ['-version']);
    tools.ffprobe = true;
    tools.versions.ffprobe = ffprobeOut.split('\n')[0].trim();
  } catch (err) {
    tools.ffprobe = false;
    tools.error = `ffprobe is not available: ${err.message}`;
  }

  try {
    const { stdout: ffmpegOut } = await execFileAsync('ffmpeg', ['-version']);
    tools.ffmpeg = true;
    tools.versions.ffmpeg = ffmpegOut.split('\n')[0].trim();
  } catch (err) {
    tools.ffmpeg = false;
    tools.error = (tools.error ? `${tools.error} | ` : '') + `ffmpeg is not available: ${err.message}`;
  }

  return tools;
}

export async function probeVideo(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const data = await probeStreams(abs);

  const videoStream = (data.streams || []).find((s) => s.codec_type === 'video');
  const audioStream = (data.streams || []).find((s) => s.codec_type === 'audio');

  if (!videoStream) {
    throw new Error(`No video stream found in file: ${filePath}`);
  }

  let fps = null;
  if (videoStream.r_frame_rate) {
    const [num, den] = videoStream.r_frame_rate.split('/').map(Number);
    if (den > 0) fps = Math.round((num / den) * 100) / 100;
  }

  const durationSec = streamDuration(videoStream, data.format?.duration) ?? 0;
  const nbFrames = Number(videoStream.nb_frames || 0) || (fps && durationSec ? Math.round(fps * durationSec) : null);

  return {
    path: abs,
    filename: path.basename(abs),
    width: videoStream.width,
    height: videoStream.height,
    aspectRatio: `${videoStream.width}:${videoStream.height}`,
    codec: videoStream.codec_name,
    pixFmt: videoStream.pix_fmt,
    fps,
    frameRate: fps ? videoStream.r_frame_rate : null,
    durationSec,
    nbFrames,
    hasAudio: Boolean(audioStream),
    audioCodec: audioStream?.codec_name || null,
    audioSampleRate: audioStream?.sample_rate || null,
    audioDurationSec: streamDuration(audioStream),
    formatName: data.format?.format_name || null,
    sizeBytes: fs.statSync(abs).size,
  };
}

export async function extractLastFrame(videoPath, outputPath, probeInfo = null) {
  const info = probeInfo || await probeVideo(videoPath);
  const outAbs = path.resolve(outputPath);
  const outDir = path.dirname(outAbs);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const attempts = [];

  // Strategy 1: Exact frame index if nbFrames is known
  if (info.nbFrames && info.nbFrames > 1) {
    const targetIdx = info.nbFrames - 1;
    try {
      if (fs.existsSync(outAbs)) fs.unlinkSync(outAbs);
      await execFileAsync('ffmpeg', [
        '-y',
        '-i', info.path,
        '-vf', `select=eq(n\\,${targetIdx})`,
        '-vframes', '1',
        outAbs,
      ]);
      if (fs.existsSync(outAbs) && fs.statSync(outAbs).size > 0) {
        attempts.push({ strategy: 'frame_index', targetIdx, success: true });
        return { path: outAbs, strategy: 'frame_index', size: fs.statSync(outAbs).size };
      }
    } catch (e) {
      attempts.push({ strategy: 'frame_index', error: e.message });
    }
  }

  // Strategy 2: End-relative seek (-sseof -0.1)
  try {
    if (fs.existsSync(outAbs)) fs.unlinkSync(outAbs);
    await execFileAsync('ffmpeg', [
      '-y',
      '-sseof', '-0.1',
      '-i', info.path,
      '-update', '1',
      '-frames:v', '1',
      outAbs,
    ]);
    if (fs.existsSync(outAbs) && fs.statSync(outAbs).size > 0) {
      attempts.push({ strategy: 'sseof', success: true });
      return { path: outAbs, strategy: 'sseof', size: fs.statSync(outAbs).size };
    }
  } catch (e) {
    attempts.push({ strategy: 'sseof', error: e.message });
  }

  // Strategy 3: Timestamp-based seek (duration - 0.05s)
  const seekTime = Math.max(0, info.durationSec - 0.05);
  try {
    if (fs.existsSync(outAbs)) fs.unlinkSync(outAbs);
    await execFileAsync('ffmpeg', [
      '-y',
      '-ss', String(seekTime),
      '-i', info.path,
      '-frames:v', '1',
      outAbs,
    ]);
    if (fs.existsSync(outAbs) && fs.statSync(outAbs).size > 0) {
      attempts.push({ strategy: 'timestamp', seekTime, success: true });
      return { path: outAbs, strategy: 'timestamp', size: fs.statSync(outAbs).size };
    }
  } catch (e) {
    attempts.push({ strategy: 'timestamp', error: e.message });
  }

  throw new Error(`Failed to extract last frame from ${videoPath}. Attempts: ${JSON.stringify(attempts)}`);
}

function normalizeClipDescriptors(inputs = [], options = {}) {
  const globalSkipLead = Number(options.skipLeadSec || 0);
  return inputs.map((item, idx) => {
    const desc = typeof item === 'string' ? { path: item } : { ...item };
    if (typeof desc.path !== 'string' || !desc.path) throw new Error(`Clip ${idx + 1} requires a path`);
    if (desc.id !== undefined && (typeof desc.id !== 'string' || !desc.id.trim())) {
      throw new Error(`Clip ${idx + 1} id must be a non-empty string`);
    }
    const isContinuation = desc.chainType === 'CONTINUATION' || desc.chained === true;
    const requestedSkip = Number(desc.skipLeadSec ?? globalSkipLead ?? 0);

    // Continuity Safeguard: NEVER trim lead-in frames from frame-chained continuation clips.
    const leadTrimSuppressed = isContinuation && requestedSkip > 0;
    const effectiveSkipLeadSec = isContinuation ? 0 : Math.max(0, requestedSkip);

    return {
      index: idx,
      id: desc.id,
      path: desc.path,
      chainType: desc.chainType || (desc.chained ? 'CONTINUATION' : 'ROOT'),
      verifiedContinuity: Boolean(desc.verifiedContinuity),
      requestedSkipLeadSec: requestedSkip,
      effectiveSkipLeadSec,
      leadTrimSuppressedForContinuity: leadTrimSuppressed,
      targetDurationSec: desc.durationSec != null ? Number(desc.durationSec) : null,
    };
  });
}

function clampFloat(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

async function probeNarration(file) {
  const absolute = path.resolve(file);
  const { streams, format } = await probeStreams(absolute);
  const audio = streams?.find((stream) => stream.codec_type === 'audio');
  if (!audio) throw new Error(`No narration audio stream found: ${file}`);
  const declaredDuration = streamDuration(audio, format?.duration);
  const cap = declaredDuration ? `,atrim=end_sample=${Math.round(declaredDuration * audioRate)}` : '';
  // Measure playable samples after decoder delay and padding, capped by the container's edit duration.
  const { stdout } = await execFileAsync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-xerror', '-nostats', '-stats_period', '60', '-i', absolute,
    '-map', '0:a:0', '-af', audioFormatFilter + cap, '-progress', 'pipe:1', '-f', 'null', '-',
  ]);
  const measured = Number([...stdout.matchAll(/^out_time_us=(\d+)\s*$/gm)].at(-1)?.[1]);
  const durationSec = Math.round(measured * audioRate / 1000000) / audioRate;
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new Error(`Could not measure narration audio duration: ${file}`);
  return { path: absolute, durationSec };
}

export async function mixAudioTrack(videoPath, audioPath, outputPath, {
  audioVolume = 1.2,
  backgroundVolume = 0.3,
  fadeInSec = 0.3,
  fadeOutSec = 0.5,
  foregroundDurationSec,
} = {}) {
  const vProbe = await probeVideo(videoPath);
  const absAudio = path.resolve(audioPath);
  if (!fs.existsSync(absAudio)) {
    throw new Error(`Audio track not found: ${audioPath}`);
  }
  const absOut = path.resolve(outputPath);
  const outDir = path.dirname(absOut);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const bgVol = clampFloat(backgroundVolume, 0, 2, 0.3);
  const fgVol = clampFloat(audioVolume, 0, 2, 1.2);
  const fIn = clampFloat(fadeInSec, 0, 10, 0.3);
  const fOut = clampFloat(fadeOutSec, 0, 10, 0.5);
  const videoSamples = Math.round(vProbe.durationSec * audioRate);
  const fgSec = Math.min(foregroundDurationSec ?? vProbe.durationSec, vProbe.durationSec);
  const startFadeOut = Math.max(0, fgSec - fOut);
  const bgChain = vProbe.hasAudio
    ? `[0:a:0]${audioFormatFilter},volume=${bgVol},apad,atrim=end_sample=${videoSamples}[bg]`
    : `anullsrc=r=${audioRate}:cl=stereo,atrim=end_sample=${videoSamples}[bg]`;
  const foreground = [audioFormatFilter, `volume=${fgVol}`, `atrim=end_sample=${Math.round(fgSec * audioRate)}`];
  if (fIn > 0) foreground.push(`afade=t=in:st=0:d=${Math.min(fIn, fgSec)}`);
  if (fOut > 0) foreground.push(`afade=t=out:st=${startFadeOut}:d=${Math.min(fOut, fgSec)}`);
  const fgChain = `[1:a:0]${foreground.join(',')}[fg]`;
  const filterComplex = `${bgChain};${fgChain};[bg][fg]amix=inputs=2:duration=first:normalize=0[aout]`;

  await execFileAsync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-xerror', '-y',
    '-i', vProbe.path,
    '-i', absAudio,
    '-filter_complex', filterComplex,
    '-map', '0:v:0',
    '-map', '[aout]',
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-ac', '2',
    '-movflags', '+faststart',
    absOut,
  ]);

  return probeVideo(absOut);
}

async function planEdit(inputPaths, options) {
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    throw new Error('concatVideos requires at least one input path');
  }
  const descriptors = normalizeClipDescriptors(inputPaths, options);
  const clips = [];
  const ids = new Set();
  for (const desc of descriptors) {
    const info = await probeVideo(desc.path);
    if (ids.has(desc.id)) throw new Error(`Duplicate clip id: ${desc.id}`);
    if (desc.id !== undefined) ids.add(desc.id);
    const maxUsable = info.durationSec - desc.effectiveSkipLeadSec;
    if (!Number.isFinite(maxUsable) || maxUsable <= 0) {
      throw new Error(`Clip ${desc.index + 1} has no duration after its lead trim: ${desc.path}`);
    }
    if (desc.targetDurationSec !== null && (!Number.isFinite(desc.targetDurationSec) || desc.targetDurationSec <= 0)) {
      throw new Error(`Clip ${desc.index + 1} durationSec must be positive`);
    }
    clips.push({ ...info, ...desc, path: info.path, usableSec: Math.min(maxUsable, desc.targetDurationSec ?? maxUsable) });
  }

  const width = Number(options.width ?? clips[0].width);
  const height = Number(options.height ?? clips[0].height);
  const rate = String(options.fps ?? clips[0].frameRate ?? 24);
  const [numerator, denominator = 1] = rate.split('/').map(Number);
  const fps = numerator / denominator;
  if ([width, height].some((axis) => !Number.isInteger(axis) || axis <= 0 || axis % 2)) {
    throw new Error('Output width and height must be positive even integers');
  }
  if (!/^\d+(?:\.\d+|\/\d+)?$/.test(rate) || !Number.isFinite(fps) || fps <= 0) {
    throw new Error('Output fps must be a positive number or fraction');
  }
  const transitionMode = options.transition || 'auto';
  if (!['auto', 'cut', 'xfade'].includes(transitionMode)) throw new Error(`Unknown transition: ${transitionMode}`);
  const xfadeType = /^[a-z0-9_]+$/i.test(String(options.xfadeTransition || ''))
    ? options.xfadeTransition
    : 'fade';
  const requestedXfadeDur = Number(options.xfadeDuration ?? (transitionMode === 'xfade' ? 0.5 : 0));
  if (!Number.isFinite(requestedXfadeDur) || requestedXfadeDur < 0) throw new Error('Crossfade duration must be non-negative');
  const segments = [];
  for (const clip of clips) {
    clip.frames = Math.max(1, Math.round(clip.usableSec * fps));
    clip.effectiveDurationSec = clip.frames / fps;
    const startSegment = segments.length === 0 || (requestedXfadeDur > 0
      && (transitionMode === 'xfade' || (transitionMode === 'auto' && clip.chainType !== 'CONTINUATION')));
    if (startSegment) segments.push({ clips: [], frames: 0 });
    const segment = segments.at(-1);
    segment.clips.push(clip);
    segment.frames += clip.frames;
  }
  const shortestSegment = Math.min(...segments.map((segment) => segment.frames));
  const overlap = Math.min(Math.round(requestedXfadeDur * fps), Math.floor(shortestSegment * 0.45));
  if (overlap === 0 && segments.length > 1) {
    segments.splice(0, segments.length, { clips, frames: clips.reduce((sum, clip) => sum + clip.frames, 0) });
  }
  let cursor = 0;
  for (const segment of segments) {
    segment.startFrame = cursor;
    for (const clip of segment.clips) {
      clip.startFrame = cursor;
      cursor += clip.frames;
      clip.endFrame = cursor;
    }
    cursor -= overlap;
  }
  const frames = cursor + overlap;
  return { clips, width, height, rate, fps, frames, segments, overlap, transitionMode, xfadeType };
}

async function renderEdit(edit, outputPath, holdFrames = 0) {
  const { clips, width, height, fps, rate, segments, overlap, xfadeType } = edit;
  const outputFrames = edit.frames + holdFrames;
  const seconds = (frames) => (frames / fps).toFixed(9);
  const samples = (frames) => Math.round(frames / fps * audioRate);
  const timebase = `settb=expr=1/(${rate}),setpts=N`;
  const filterParts = [];
  const ffmpegArgs = ['-hide_banner', '-loglevel', 'error', '-xerror', '-y', '-filter_complex_threads', '1'];

  for (const [i, info] of clips.entries()) {
    if (info.effectiveSkipLeadSec > 0) {
      ffmpegArgs.push('-ss', String(info.effectiveSkipLeadSec));
    }
    ffmpegArgs.push('-i', info.path);

    filterParts.push(
      `[${i}:v:0]setpts=PTS-STARTPTS,fps=${rate},tpad=stop_mode=clone:stop=1,trim=end_frame=${info.frames},` +
      `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,` +
      `setsar=1,${timebase},format=yuv420p[v${i}]`
    );
    const audio = info.hasAudio
      ? `[${i}:a:0]${audioFormatFilter},apad`
      : `anullsrc=r=${audioRate}:cl=stereo`;
    filterParts.push(`${audio},atrim=end_sample=${samples(info.frames)}[a${i}]`);
  }

  const nodes = segments.map((segment, index) => {
    const indexes = segment.clips.map((clip) => clip.index);
    if (indexes.length === 1) return { v: `v${indexes[0]}`, a: `a${indexes[0]}` };
    const concatIn = indexes.map((i) => `[v${i}][a${i}]`).join('');
    filterParts.push(
      `${concatIn}concat=n=${indexes.length}:v=1:a=1[concat${index}][sa${index}]`,
      `[concat${index}]${timebase}[sv${index}]`
    );
    return { v: `sv${index}`, a: `sa${index}` };
  });
  let { v, a } = nodes[0];
  for (let i = 1; i < nodes.length; i++) {
    filterParts.push(
      `[${v}][${nodes[i].v}]xfade=transition=${xfadeType}:duration=${seconds(overlap)}:offset=${seconds(segments[i].startFrame)}[xv${i}]`,
      `[${a}][${nodes[i].a}]acrossfade=ns=${samples(overlap)}[xa${i}]`
    );
    v = `xv${i}`;
    a = `xa${i}`;
  }
  filterParts.push(
    `[${v}]trim=end_frame=${edit.frames},tpad=stop_mode=clone:stop=${holdFrames},${timebase}[outv]`,
    `[${a}]apad,atrim=end_sample=${samples(outputFrames)}[outa]`
  );
  ffmpegArgs.push(
    '-filter_complex', filterParts.join(';'), '-map', '[outv]', '-map', '[outa]',
    '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', String(audioRate), '-ac', '2', '-movflags', '+faststart', outputPath
  );
  await execFileAsync('ffmpeg', ffmpegArgs);
  return probeVideo(outputPath);
}

function verifyOutput(probe, frames, fps) {
  const expectedDurationSec = frames / fps;
  const durationMatch = probe.nbFrames === frames && Math.abs(probe.durationSec - expectedDurationSec) < 0.5 / fps;
  const audioDurationMatch = probe.audioDurationSec !== null
    && Math.abs(probe.audioDurationSec - expectedDurationSec) <= audioToleranceSec;
  return {
    expectedDurationSec,
    actualDurationSec: probe.durationSec,
    expectedFrames: frames,
    actualFrames: probe.nbFrames,
    durationMatch,
    allClipsDecodable: true,
    muxedAudioDurationSec: probe.audioDurationSec,
    audioDurationMatch,
  };
}

export async function concatVideos(inputPaths, outputPath, options = {}) {
  const edit = await planEdit(inputPaths, options);
  const output = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const outputProbe = await renderEdit(edit, output);
  return {
    outputPath: output,
    outputProbe,
    clips: edit.clips,
    transitionMode: edit.transitionMode,
    segmentCount: edit.segments.length,
    expectedDuration: edit.frames / edit.fps,
    actualDuration: outputProbe.durationSec,
    durationDelta: Math.abs(outputProbe.durationSec - edit.frames / edit.fps),
  };
}

async function planNarration(options, edit) {
  const policy = options.narrationOverrun ?? 'error';
  if (!['error', 'extend-still', 'trim'].includes(policy)) {
    throw new Error('narrationOverrun must be error, extend-still, or trim');
  }
  if (!options.narration) return { holdFrames: 0, narration: null };
  const voice = await probeNarration(options.narration);
  const pictureEndSec = edit.frames / edit.fps;
  const narrationEndSec = voice.durationSec;
  const delta = narrationEndSec - pictureEndSec;
  const overrunSec = delta > 0.5 / audioRate ? delta : 0;
  const holdFrames = overrunSec > 0 && policy === 'extend-still'
    ? Math.ceil(narrationEndSec * edit.fps - 0.000001) - edit.frames
    : 0;
  const finalPictureEndSec = (edit.frames + holdFrames) / edit.fps;
  const narrationUsedSec = Math.min(narrationEndSec, finalPictureEndSec);
  const narration = {
    path: voice.path,
    pictureEndSec,
    narrationEndSec,
    overrunSec,
    treatment: overrunSec > 0 ? policy : 'fits',
    extendedSec: holdFrames / edit.fps,
    trimmedSec: overrunSec > 0 && policy === 'trim' ? overrunSec : 0,
    narrationUsedSec,
    postNarrationSec: finalPictureEndSec - narrationUsedSec,
  };
  if (overrunSec > 0 && policy === 'error') {
    const message = `${overrunSec.toFixed(3)} s of narration extends beyond the picture ` +
      `(picture ends at ${pictureEndSec.toFixed(3)} s, narration at ${narrationEndSec.toFixed(3)} s). ` +
      'Revise the cut or choose --narration-overrun extend-still or trim.';
    throw Object.assign(new Error(message), { code: 'NARRATION_OVERRUN', details: narration });
  }
  return { holdFrames, narration };
}

function checkDestinations(destinations, sources) {
  const nearest = (part) => fs.existsSync(part)
    ? fs.realpathSync.native(part)
    : path.join(nearest(path.dirname(part)), path.basename(part));
  const identity = (file) => {
    const real = nearest(path.resolve(file));
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  const sourcePaths = new Set(sources.map(identity));
  const seen = new Set();
  for (const destination of destinations) {
    const key = identity(destination);
    if (sourcePaths.has(key)) throw new Error(`Assembly destination would overwrite an input: ${destination}`);
    if (seen.has(key)) throw new Error(`Assembly destinations must be distinct: ${destination}`);
    seen.add(key);
  }
}

export async function assembleProduction(options = {}) {
  const tools = await checkFFmpegTools();
  if (!tools.ffmpeg || !tools.ffprobe) throw new Error(`FFmpeg prerequisite missing: ${tools.error}`);
  if (!options.inputs?.length) throw new Error('No input clips provided for assembly');

  const outputPath = path.resolve(options.output || 'assembly_output.mp4');
  const framesDir = path.resolve(options.framesDir || path.join(path.dirname(outputPath), 'continuation_frames'));
  const reportPath = options.report ? path.resolve(options.report) : null;
  const edit = await planEdit(options.inputs, options);
  const { holdFrames, narration } = await planNarration(options, edit);
  const outputFrames = edit.frames + holdFrames;
  const { art, captions } = planOverlays(options, edit, outputFrames, outputPath);
  const frames = options.extractFrames ? edit.clips.map((clip) => {
    const name = `shot_${String(clip.index + 1).padStart(2, '0')}_last_frame.png`;
    return { clip, name, destination: path.join(framesDir, name) };
  }) : [];
  checkDestinations(
    [outputPath, reportPath, captions?.path, captions?.previewPath, ...frames.map((frame) => frame.destination)].filter(Boolean),
    [...edit.clips.map((clip) => clip.path), ...art.track.map((asset) => asset.path), narration?.path, options.music,
      options.manifestSource, captions?.fontPath].filter(Boolean)
  );

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const workDir = fs.mkdtempSync(path.join(path.dirname(outputPath), '.assembly-'));
  const stage = (name) => path.join(workDir, name);
  const entries = [];
  const extractedFrames = [];
  try {
    let currentVideo = stage('picture.mp4');
    let outputProbe = await renderEdit(edit, currentVideo, holdFrames);
    if (art.track.length) {
      const target = stage('artwork.mp4');
      await renderLayers(currentVideo, target, workDir, edit, { art: art.track });
      currentVideo = target;
      outputProbe = await probeVideo(target);
    }
    if (narration) {
      currentVideo = stage('narrated.mp4');
      outputProbe = await mixAudioTrack(outputProbe.path, narration.path, currentVideo, {
        audioVolume: options.narrationVolume ?? 1.2,
        backgroundVolume: options.sfxVolume ?? 0.3,
        fadeInSec: options.fadeInSec ?? 0,
        fadeOutSec: options.fadeOutSec ?? 0,
        foregroundDurationSec: narration.narrationUsedSec,
      });
    }
    if (options.music) {
      currentVideo = stage('music.mp4');
      outputProbe = await mixAudioTrack(outputProbe.path, options.music, currentVideo, {
        audioVolume: options.musicVolume ?? 0.25,
        backgroundVolume: 1.0,
        fadeInSec: options.musicFadeInSec ?? 1.0,
        fadeOutSec: options.musicFadeOutSec ?? 1.5,
      });
    }
    const verification = verifyOutput(outputProbe, outputFrames, edit.fps);
    if (!verification.durationMatch || !verification.audioDurationMatch) {
      throw new Error(`Assembly duration verification failed: ${JSON.stringify(verification)}`);
    }
    if (captions) {
      const subtitle = stage('captions.vtt');
      writeWebVtt(subtitle, captions.cues);
      entries.push([subtitle, captions.path]);
      if (captions.previewPath) {
        const preview = stage('preview.mp4');
        await renderLayers(currentVideo, preview, workDir, edit, captions);
        const previewProbe = await probeVideo(preview);
        captions.previewVerification = verifyOutput(previewProbe, outputFrames, edit.fps);
        if (!captions.previewVerification.durationMatch || !captions.previewVerification.audioDurationMatch) {
          throw new Error(`Caption preview duration verification failed: ${JSON.stringify(captions.previewVerification)}`);
        }
        entries.push([preview, captions.previewPath]);
      }
    }
    for (const { clip, name, destination } of frames) {
      const frame = await extractLastFrame(clip.path, stage(name), clip);
      entries.push([frame.path, destination]);
      extractedFrames.push({
        clipIndex: clip.index + 1, clipPath: clip.path, framePath: destination, strategy: frame.strategy, sizeBytes: frame.size,
      });
    }
    const report = {
      assembledAt: new Date().toISOString(),
      ffmpeg: tools.versions,
      output: {
        path: outputPath,
        width: outputProbe.width,
        height: outputProbe.height,
        fps: outputProbe.fps,
        durationSec: outputProbe.durationSec,
        sizeBytes: outputProbe.sizeBytes,
        hasAudio: outputProbe.hasAudio,
        codec: outputProbe.codec,
        audioCodec: outputProbe.audioCodec,
        audioDurationSec: outputProbe.audioDurationSec,
      },
      audioStrategy: {
        sourceAudioPreserved: true,
        audioFormat: '48kHz stereo AAC',
        narrationMixed: Boolean(narration),
        musicMixed: Boolean(options.music),
        sfxVolumeDuck: narration ? (options.sfxVolume ?? 0.3) : 1.0,
        narration,
      },
      continuityReport: {
        transitionMode: edit.transitionMode,
        segmentCount: edit.segments.length,
        suppressedLeadTrims: edit.clips.filter((clip) => clip.leadTrimSuppressedForContinuity)
          .map((clip) => ({ index: clip.index + 1, path: clip.path, reason: 'CONTINUATION_FRAME_PROTECTION' })),
      },
      clips: edit.clips.map((clip) => ({
        index: clip.index + 1,
        id: clip.id,
        filename: clip.filename,
        path: clip.path,
        chainType: clip.chainType,
        effectiveSkipLeadSec: clip.effectiveSkipLeadSec,
        leadTrimSuppressedForContinuity: clip.leadTrimSuppressedForContinuity,
        durationSec: clip.durationSec,
        effectiveDurationSec: clip.effectiveDurationSec,
        startFrame: clip.startFrame,
        endFrame: clip.endFrame,
        resolution: `${clip.width}x${clip.height}`,
        hasAudio: clip.hasAudio,
      })),
      extractedContinuationFrames: extractedFrames,
      captions,
      overlays: art.track,
      omittedOverlays: art.omitted,
      verification,
    };
    if (reportPath) {
      report.reportSavedPath = reportPath;
      const reportFile = stage('report.json');
      fs.writeFileSync(reportFile, JSON.stringify(report, null, 2), 'utf8');
      entries.push([reportFile, reportPath]);
    }
    entries.push([currentVideo, outputPath]);
    publishAssembly(entries);
    return report;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function readManifest(file) {
  const absolute = path.resolve(file);
  const dir = path.dirname(absolute);
  const data = JSON.parse(fs.readFileSync(absolute, 'utf8').replace(/^\uFEFF/, ''));
  if (!data || typeof data !== 'object' || !Array.isArray(data.clips)) {
    throw new Error('Assembly manifest must contain a clips array');
  }
  const local = (value) => typeof value === 'string' ? path.resolve(dir, value) : value;
  const clips = data.clips.map((item) => {
    const entry = typeof item === 'string' ? { path: item } : item;
    const source = local(entry?.path);
    // A clips-only manifest can still refer to media relative to the working directory.
    return { ...entry, path: source && !fs.existsSync(source) ? entry.path : source };
  });
  const options = { ...data, inputs: clips, manifestSource: absolute };
  for (const key of ['narration', 'music', 'output', 'report', 'framesDir']) {
    options[key] = local(data[key]);
  }
  if (Array.isArray(data.overlays)) {
    options.overlays = data.overlays.map((entry) => entry && { ...entry, path: local(entry.path) });
  }
  if (data.captions && typeof data.captions === 'object' && !Array.isArray(data.captions)) {
    options.captions = {
      ...data.captions, path: local(data.captions.path), preview: local(data.captions.preview),
      fontPath: local(data.captions.fontPath),
    };
  }
  return options;
}

const usage = 'Usage: node scripts/assemble-video.mjs (--inputs <clip1> <clip2> ... | --manifest <edit.json>) ' +
  '[--output final.mp4] [--transition auto|cut|xfade] [--xfade-duration 0.5] [--skip-lead 1.0] ' +
  '[--narration <audio>] [--narration-overrun error|extend-still|trim] [--music <audio>] ' +
  '[--captions-output <captions.vtt>] [--caption-preview [<preview.mp4>]] [--extract-frames] [--report report.json]';

async function runCli(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    return;
  }
  const inputs = [];
  const overrides = {};
  let manifest = {};
  let subtitle;
  let preview;
  const fields = {
    '-o': 'output', '--output': 'output', '-r': 'report', '--report': 'report', '--transition': 'transition',
    '--narration': 'narration', '--narration-overrun': 'narrationOverrun', '--music': 'music',
    '--width': 'width', '--height': 'height', '--fps': 'fps',
    '--xfade-duration': 'xfadeDuration', '--skip-lead': 'skipLeadSec',
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const argument = () => {
      if (!args[i + 1] || args[i + 1].startsWith('-')) throw new Error(`${arg} requires a value`);
      return args[++i];
    };
    if (arg === '--inputs' || arg === '-i') {
      inputs.push(argument());
      while (args[i + 1] && !args[i + 1].startsWith('-')) inputs.push(args[++i]);
    } else if (arg === '--manifest' || arg === '-m') {
      if (manifest.inputs) throw new Error('Specify a single assembly manifest');
      manifest = readManifest(argument());
      inputs.push(...manifest.inputs);
    } else if (arg === '--extract-frames' || arg === '-f') {
      overrides.extractFrames = true;
    } else if (arg === '--captions-output') {
      subtitle = argument();
    } else if (arg === '--caption-preview') {
      preview = args[i + 1] && !args[i + 1].startsWith('-') ? args[++i] : true;
    } else if (Object.hasOwn(fields, arg)) {
      overrides[fields[arg]] = argument();
    } else {
      throw new Error(`Unknown assembly option ${arg}`);
    }
  }
  const options = { ...manifest, ...overrides, inputs };
  options.output ??= 'final_assembled.mp4';
  options.xfadeDuration ??= 0.5;
  if (subtitle || preview) {
    if (!options.captions) throw new Error('Caption output and preview require authored captions in --manifest');
    if (subtitle) options.captions.path = subtitle;
    if (preview) options.captions.preview = preview;
  }
  if (!inputs.length) throw new Error(usage);
  const report = await assembleProduction(options);
  console.log('Assembly complete:', report.output.path);
  console.log(`  Duration: ${report.output.durationSec}s, dimensions: ${report.output.width}x${report.output.height}`);
  const narration = report.audioStrategy.narration;
  if (narration) {
    console.log(`  Picture end before treatment is ${narration.pictureEndSec.toFixed(3)} s. Narration ends at ${narration.narrationEndSec.toFixed(3)} s.`);
    if (narration.overrunSec) {
      console.log(`  Narration overrun of ${narration.overrunSec.toFixed(3)} s treated with ${narration.treatment}.`);
    }
  }
  if (report.captions) {
    console.log('  Editable captions:', report.captions.path);
    if (report.captions.previewPath) console.log('  Caption preview:', report.captions.previewPath);
  }
  if (report.extractedContinuationFrames.length) {
    console.log(`  Continuation frames extracted: ${report.extractedContinuationFrames.length}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error('Assembly failed:', err.message);
    process.exitCode = 1;
  });
}

