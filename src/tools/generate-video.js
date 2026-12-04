import { logger } from '../utils/logger.js';
import { getPage } from '../browser/connect.js';
import { jobQueue } from '../queue/job-queue.js';
import { FlowError, ErrorCodes } from '../utils/errors.js';
import { takeScreenshot } from '../utils/screenshots.js';
import { detectPageElements, configureGenerationUI, configurePromptBar, ensureManualMode, readToolState, readAuthoritativeSettings, attachReferenceFiles, setPromptBarMode, setPromptBarModel } from '../browser/safe-actions.js';
import { saveMetadata, getOutputDir } from '../utils/file-manager.js';
import { ensureProjectInContext, navigateToSidebar, extractProjectId } from '../navigation/project-navigator.js';
import { insertMentionReferences, collectMentionNames } from '../navigation/mentions.js';
import { buildVideoPrompt, checkPromptContradictions, normalizeDuration, normalizePromptText, readEditorText } from '../utils/prompt.js';
import { resolveSafePath } from '../utils/sanitize.js';
import { getSelectors } from '../utils/selectors.js';
import { get } from '../utils/config.js';
import { resolveModel, getUniverse, resolveIngredientsDuration, isModelLiveVerified } from '../utils/models.js';
import { commitPreparedGeneration } from '../domain/commit-prepared-generation.js';
import { withUiTransaction, assertUiCurrent } from '../browser/ui-transaction.js';


import { extractObservedAccount } from '../browser/app-state.js';
import { parseCostLabel } from '../browser/cost-quote.js';
import { getSessionScope } from '../browser/session-scope.js';
import { buildHandlerSubmissionContext } from '../domain/handler-submission-context.js';
import { executeDurableSubmission } from '../domain/submission-adapter.js';
import { createOperationStore } from '../domain/operations.js';
import { getFlowHome } from '../utils/config.js';
import { getStory, findStoryForProject } from '../script/store.js';
import { evaluateStoryBudget } from '../script/budget.js';
import { assertTakeScope, resolveTakeBinding, saveTakePreparation } from '../script/take-store.js';
import { readTakeComposerDigest } from '../browser/take-composer.js';
import { getReservedProjectCredits } from '../utils/project-credit-budget.js';
import {
  assertAccountActive,
  getAccountCooldown,
  detectSafetySignal,
  tripAccountCooldown,
} from '../domain/account-circuit-breaker.js';




import {setVideoReferenceMode, attachVideoFrame} from '../browser/video-frames.js';
import fs from 'fs';
import path from 'path';

function selectVideoModel(requested) {
  // Dynamic universe: user config ∪ live discovery ∪ fallback — no frozen list.
  const r = resolveModel(requested, 'video');
  return r ? r : null;
}

export function isVideoPreparationVerified({ settingsVerified, attachVerified, frames = {}, failedMentions = [], failedSettings = [], blockers = [] }) {
  return settingsVerified === true && attachVerified === true
    && Object.values(frames).every(frame => frame.verified === true)
    && failedMentions.length === 0 && failedSettings.length === 0 && blockers.length === 0;
}

/**
 * Pure live-poll ceiling (P1-1), unit-tested. The job watchdog
 * (jobTimeoutMs) fires on its own timer while the handler polls, so the
 * ceiling stays strictly under an active watchdog (30s margin): the handler
 * always settles first and the terminal-state guards stay a backstop.
 * No config defaults are changed here — this only reads them.
 */
export function resolveVideoPollCeilingMs({ generationTimeoutMs = 120000, jobTimeoutMs = 300000 } = {}) {
  const floor = Math.max(Number(generationTimeoutMs) || 0, 360000);
  if (!Number.isFinite(Number(jobTimeoutMs)) || Number(jobTimeoutMs) <= 0) return floor;
  return Math.max(0, Math.min(floor, Number(jobTimeoutMs) - 30000));
}

function resolveFrame(p, label) {
  if (!p) return null;
  const abs = resolveSafePath(p);
  if (!fs.existsSync(abs)) {
    throw new FlowError(ErrorCodes.INVALID_PARAMS, `${label} not found: ${p}. In JSON or JavaScript tool calls, use forward slashes (C:/folder/image.jpg) or escape each backslash.`);
  }
  const stat = fs.statSync(abs);
  if (!stat.isFile() || stat.size > 25 * 1024 * 1024) {
    throw new FlowError(ErrorCodes.INVALID_PARAMS, `${label} must be an image file ≤ 25MB`);
  }
  return abs;
}


export async function handleGenerateVideo(args) {
  if (!args || typeof args.prompt !== 'string' || !args.prompt.trim()) {
    throw new FlowError(ErrorCodes.INVALID_PARAMS, 'prompt is required and must be a non-empty string');
  }
  if (args.prompt.trim().length > 8000) {
    throw new FlowError(ErrorCodes.INVALID_PARAMS, 'prompt must be ≤ 8000 characters');
  }
  const takeBinding = args.revisionId !== undefined || args.shotId !== undefined
    ? resolveTakeBinding(args, { current: true })
    : null;
  if (takeBinding && args.project_url && args.project_url.replace(/\/$/, '') !== takeBinding.projectUrl) {
    throw new FlowError(ErrorCodes.INVALID_PARAMS, 'project_url must match the project bound to the shot.');
  }
  const sessionSubmission = getSessionScope()?.handlerSubmission;
  if (takeBinding && sessionSubmission && args.confirm_generate === true) {
    throw new FlowError(ErrorCodes.INVALID_PARAMS, 'Prepare a tracked shot first, then call flow_generate_confirm with that preparation job ID.');
  }
  // Prompt scaffold: scene+action only, optics in UI selectors; model-aware audio gating.
  const preliminaryModel = selectVideoModel(args.model)?.name || args.model || null;
  let prompt = buildVideoPrompt({
    prompt: args.prompt,
    subject: args.subject,
    setting: args.setting,
    camera: args.camera,
    style: args.style,
    model: preliminaryModel,
    audio: args.audio,
    negative: args.negative,
    includeStandardNegative: args.include_standard_negative === true,
  });
  const durations = getUniverse().durations || get('durations', ['4s', '6s', '8s', '10s']);
  const rawDuration = args.duration ?? '4s';
  const requestedDuration = typeof rawDuration === 'number' ? `${rawDuration}s` : String(rawDuration);
  const durationOk = typeof rawDuration === 'number' ? requestedDuration : normalizeDuration(requestedDuration, durations);
  // Frames + ingredients planning before job creation (fail fast, no browser needed).
  const startFrame = resolveFrame(args.start_frame || args.hero_frame, 'start_frame');
  const endFrame = resolveFrame(args.end_frame, 'end_frame');
  const anchorFrame = args.anchor_frame ? resolveFrame(args.anchor_frame, 'anchor_frame') : null;
  const frameStart = startFrame || anchorFrame;
  const hasFrames = Boolean(frameStart || endFrame);
  const refPaths = [frameStart, endFrame].filter(Boolean);
  const uploadRefs = Array.isArray(args.reference_images) ? args.reference_images : [];
  const resolvedUploads = [];
  for (const p of uploadRefs) {
    resolvedUploads.push(resolveFrame(p, 'reference_images[]'));
  }
  // P0-6: shared @name collection (same order/semantics as the image tool).
  const mentionNames = collectMentionNames(args);
  if (hasFrames && (resolvedUploads.length || mentionNames.length)) {
    throw new FlowError(ErrorCodes.INVALID_PARAMS, 'Flow Frames and Ingredients are separate modes. Use start/end frames OR reference_images/ingredients, not both.');
  }
  if (startFrame && anchorFrame && startFrame !== anchorFrame) {
    throw new FlowError(ErrorCodes.INVALID_PARAMS, 'anchor_frame is a fallback start frame; it cannot differ from an explicit start_frame.');
  }
  if (mentionNames.length > 3) {
    throw new FlowError(ErrorCodes.INVALID_PARAMS, `Flow supports max 3 ingredients per prompt; got ${mentionNames.length}. Trim to the 3 strongest (face + location + prop/style).`);
  }
  const job = jobQueue.createJob('video_generation', {
    prompt,
    raw_prompt: args.prompt.trim(),
    camera: args.camera,
    style: args.style,
    model: args.model || 'auto',
    ratio: args.ratio || '16:9',
    duration: requestedDuration,
    quality: args.quality || get('defaultQuality', '720p'),
    quantity: args.quantity || 1,
    useCharacter: args.use_character,
    useScene: args.use_scene,
    references: args.references,
    reference_images: resolvedUploads,
    ingredients: mentionNames,
    start_frame: startFrame,
    end_frame: endFrame,
    anchor_frame: anchorFrame,
    shots: Array.isArray(args.shots) ? args.shots : null,
    project_name: args.project_name,
    campaign: args.campaign,
    scriptId: args.scriptId ?? args.storyId ?? null,
  });

  try {
    jobQueue.startJob(job.id);
    const page = getPage();

    const prepared = await withUiTransaction(async ({ epoch }) => {
    assertUiCurrent(epoch);

    // Ensure we're in a project context
    await ensureProjectInContext(page, takeBinding ? { project_url: takeBinding.projectUrl } : {
      name: args.project_name,
      campaign: args.campaign,
      project_url: args.project_url,
    });
    if (takeBinding) {
      const account = extractObservedAccount(await page.content().catch(() => ''));
      assertTakeScope(takeBinding, page.url(), account);
    }

    // Ensure we are on the main project composer page (not a subroute like /character or /tools)
    const curUrl = page.url() || '';
    if (/\/project\/[^/]+\/(?:character|tools|trash)/i.test(curUrl)) {
      const rootUrl = curUrl.replace(/\/(?:character|tools|trash).*/i, '');
      logger.info('Navigating from subroute back to project composer', { from: curUrl, to: rootUrl });
      await page.goto(rootUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2000);
    }

    // Agent mode hijacks the prompt box — turn it OFF every run, verified.
    try {
      await ensureManualMode(page);
    } catch (e) {
      throw new FlowError(ErrorCodes.MANUAL_VERIFICATION_REQUIRED, e.message);
    }
    const preState = await readToolState(page);
    logger.info('Tool state before video prep', preState);

    // Select model + capability gate (dynamic universe; unknown models get
    // conservative caps and fail closed on ingredients).
    const resolved = selectVideoModel(args.model);
    if (!resolved) {
      const available = getUniverse().videoModels;
      throw new FlowError(ErrorCodes.MODEL_NOT_AVAILABLE,
        `Video model "${args.model}" not available. Available: ${available.join(', ')} (or auto; refresh via flow_list_models)`,
        { requested: args.model, available });
    }
    const model = resolved.name;
    const caps = resolved.caps;
    prompt = buildVideoPrompt({
      prompt: args.prompt,
      subject: args.subject,
      setting: args.setting,
      camera: args.camera,
      style: args.style,
      model,
      audio: args.audio,
      negative: args.negative,
      includeStandardNegative: args.include_standard_negative === true,
    });
    if (mentionNames.length > 0 && !caps.ingredients) {
      // No static caps table for brand-new models (e.g. Omni 1.1 Flash) —
      // the live UI is the arbiter. Attempt the @-insert, which fails closed
      // on its own (zero inserts block before any paid click).
      logger.warn('Model caps say no ingredients — attempting anyway, UI decides', { model, ingredients: mentionNames });
    }
    logger.info('Using video model (dynamic universe)', { model, requested: args.model || 'auto', from: resolved.from });
    const liveRun = args.confirm_generate === true;
    const sessionSubmissionScope = getSessionScope()?.handlerSubmission;
    const preAccountHint = sessionSubmissionScope?.expectedAccount || get('expectedAccount', null);
    const preAccountCooldown = preAccountHint ? getAccountCooldown(preAccountHint) : null;
    if (liveRun && preAccountCooldown?.active) {
      assertAccountActive(preAccountHint);
    }

    // Try to find video UI — look for textarea, selectors, etc.
    const elements = await detectPageElements(page);
    logger.info('Page elements in project for video', {
      buttons: elements.buttons.length,
      inputs: elements.inputs.length,
    });

    // Find prompt input from the dynamic selector registry — try current view
    // first, then navigate sidebar.
    let promptInput = null;
    const promptCandidates = getSelectors('promptInput').map(sel => page.locator(sel).first());

    for (const candidate of promptCandidates) {
      if (await candidate.isVisible().catch(() => false)) {
        promptInput = candidate;
        break;
      }
    }

    if (!promptInput) {
      logger.info('No prompt found on current view, trying sidebar navigation');
      await navigateToSidebar(page, 'Tools');
      await page.waitForTimeout(2000);

      for (const candidate of promptCandidates) {
        if (await candidate.isVisible().catch(() => false)) {
          promptInput = candidate;
          break;
        }
      }
    }

    if (!promptInput) {
      await takeScreenshot(page, 'no-prompt-input-video');
      throw new FlowError(ErrorCodes.UNKNOWN_UI_CHANGE, 'Could not find prompt input for video');
    }

    // Select ratio
    const ratios = get('videoRatios', ['9:16', '16:9']);
    const ratio = args.ratio || '16:9';
    if (!ratios.includes(ratio)) {
      throw new FlowError(ErrorCodes.RATIO_NOT_AVAILABLE, `Ratio ${ratio} not available for video`);
    }

    // Select duration: Ingredients to Video requires 8s; duration mismatch fails fast.
    if (!durationOk) {
      const allowed = get('durations', ['4s', '6s', '8s', '10s']);
      throw new FlowError(ErrorCodes.INVALID_PARAMS,
        `Duration "${requestedDuration}" not available. Available: ${allowed.join(', ')}`,
        { requested: requestedDuration, available: allowed });
    }
    // P1-2: ingredients duration gate lives in the capability system, not a
    // hardcoded model-blind check. Every model still resolves to the
    // conservative '8s' force today (identical behavior); P1-3 discovery may
    // relax per-model values once verified against the live UI.
    const durationDecision = resolveIngredientsDuration(caps, requestedDuration, mentionNames.length > 0);
    const effectiveDuration = durationDecision.duration;
    if (durationDecision.forced) {
      logger.warn('Ingredients to Video requires 8s for this model — overriding duration', { requested: requestedDuration, model });
    }

    const qty = Math.min(Math.max(Number(args.quantity) || 1, 1), 4);
    const warnings = checkPromptContradictions({ prompt: args.prompt, ingredients: mentionNames, startFrame, endFrame });
    if (preAccountCooldown?.active) {
      warnings.push(`Account "${preAccountCooldown.accountKey}" is in safety cooldown for ${preAccountCooldown.remainingSec}s (reason: ${preAccountCooldown.reason}). Paid submission is blocked until cooldown expires.`);
    }
    for (const w of warnings) logger.warn('Prompt QC', { warning: w });

    // Drive the bottom prompt bar directly (user-verified map: Image/Video,
    // ratios, model row, x1..x4, 360p/720p, 4s/6s/8s/10s). ORDER MATTERS:
    // mode first (switching resets the model), then model (it determines
    // which option rows the panel shows), then the rest in one batch.
    // Strict in the live path (paid click), warn-only in prepare-only.
    // Before prompt fill (open pickers block the input).
    const liveQualities = getUniverse().qualities || [];
    const wantQuality = args.quality || get('defaultQuality', '720p');
    const quality = liveQualities.find(q => String(q).toLowerCase() === String(wantQuality).toLowerCase());
    const modeRes = await setPromptBarMode(page, 'Video');
    const referenceModeRes = hasFrames || resolvedUploads.length || mentionNames.length
      ? await setVideoReferenceMode(page, hasFrames ? 'frames' : 'ingredients') : null;
    const modelRes = await setPromptBarModel(page, model);
    const barSets = [
      modeRes, ...(referenceModeRes ? [referenceModeRes] : []), modelRes,
      ...(quality ? [] : [{ ok: false, verified: false, kind: 'quality', detail: `quality "${wantQuality}" not in live list (${liveQualities.join('/')})` }]),
      ...await configurePromptBar(page, {
        ratio, quantity: qty,
        ...(quality ? { quality } : {}),
        duration: effectiveDuration,
      }),
    ];
    logger.info('Prompt-bar setup results', { barSets: barSets.map(s => `${s.kind}=${s.detail}`) });
    const barFailed = barSets.filter(s => !s.ok);
    if (barFailed.length > 0) {
      await takeScreenshot(page, 'bar-setup-mismatch');
      const msg = `Prompt-bar setup failed: ${barFailed.map(s => `${s.kind} (${s.detail})`).join('; ')}. Set them manually in Flow's bottom bar, then retry. No credits spent.`;
      if (liveRun) throw new FlowError(ErrorCodes.MANUAL_VERIFICATION_REQUIRED, msg, { barSets });
      logger.warn(`Bar setup unverified — continuing prepare-only. ${msg}`);
    }

    // Enforce the settings actively in the UI — warn (not throw) in prepare-only
    // mode: no credits are spent, and the new Flow chat UI may not expose
    // classic mode/ratio/duration tabs until a prompt is entered. Live
    // generation (auto_confirm=true) must throw on mismatch instead.
    // The current prompt-bar driver already read back every setting. Do not
    // run the obsolete tab driver over a verified radio-button UI and emit
    // false "tab not found" errors (or mutate the settings a second time).
    const uiResult = barSets.every(s => s.ok && s.verified)
      ? {ok:true, verified:barSets.map(s=>s.kind), failures:[]}
      : await configureGenerationUI({
      mode: 'Video',
      ratio,
      model,
      duration: effectiveDuration,
      quantity: qty
    });
    const uiSkipped = uiResult && uiResult.ok === false ? uiResult.failures : [];
    if (uiSkipped.length > 0) {
      await takeScreenshot(page, 'video-ui-mismatch');
      logger.warn('Generation UI settings unverified — continuing prepare-only', { failures: uiSkipped });
    }

    // F04: Read back tool settings from UI and verify requested vs actual
    const authoritative = await readAuthoritativeSettings(page).catch(() => null);
    const postToolState = authoritative || await readToolState(page).catch(() => null);
    const settingsBlockers = [];
    const fields = {};
    const actualMode = (authoritative?.mode || postToolState?.mode || '').toLowerCase();
    const modeOk = actualMode === 'video';
    fields.mode = { verified: modeOk, evidence: actualMode || 'unknown' };
    if (!modeOk) {
      settingsBlockers.push({ field: 'mode', code: 'MODE_MISMATCH', requested: 'video', observed: actualMode || null, action: 'switch to Video mode in Flow prompt bar' });
      warnings.push(`Mode read-back mismatch: requested video, UI shows ${actualMode || 'none'}`);
    }
    const actualModel = authoritative?.model || (postToolState?.model !== 'unknown' ? postToolState?.model : null);
    const modelOk = Boolean(actualModel && (actualModel.toLowerCase() === model.toLowerCase() || isModelLiveVerified(model, actualModel)));
    const effectiveModelOk = modelOk || (modelRes && modelRes.ok && modelRes.verified && !actualModel);
    fields.model = { verified: effectiveModelOk, evidence: actualModel || (effectiveModelOk ? model : 'unknown') };
    if (!effectiveModelOk) {
      settingsBlockers.push({ field: 'model', code: 'MODEL_NOT_CONFIRMED', requested: model, observed: actualModel || null, action: 'select the requested model in settings panel' });
      warnings.push(`Model read-back mismatch: requested ${model}, UI shows ${actualModel || 'none'}`);
    }
    const actualRatio = authoritative?.ratio || postToolState?.ratio || null;
    const ratioOk = actualRatio === ratio;
    fields.ratio = { verified: ratioOk, evidence: actualRatio || 'unknown' };
    if (!ratioOk) {
      settingsBlockers.push({ field: 'ratio', code: 'RATIO_MISMATCH', requested: ratio, observed: actualRatio, action: 'select requested aspect ratio' });
      warnings.push(`Ratio read-back mismatch: requested ${ratio}, UI shows ${actualRatio || 'none'}`);
    }
    const actualQuality = authoritative?.quality || postToolState?.quality || null;
    const qualityOk = !wantQuality || (actualQuality && actualQuality.toLowerCase() === wantQuality.toLowerCase());
    fields.quality = { verified: qualityOk, evidence: actualQuality || 'unknown' };
    if (!qualityOk) {
      settingsBlockers.push({ field: 'quality', code: 'QUALITY_MISMATCH', requested: wantQuality, observed: actualQuality, action: 'select requested quality in settings' });
      warnings.push(`Quality read-back mismatch: requested ${wantQuality}, UI shows ${actualQuality || 'none'}`);
    }
    const actualDuration = authoritative?.duration || postToolState?.duration || null;
    const durationOk_ = actualDuration === effectiveDuration;
    fields.duration = { verified: durationOk_, evidence: actualDuration || 'unknown' };
    if (!durationOk_) {
      settingsBlockers.push({ field: 'duration', code: 'DURATION_MISMATCH', requested: effectiveDuration, observed: actualDuration, action: 'select requested duration in settings' });
      warnings.push(`Duration read-back mismatch: requested ${effectiveDuration}, UI shows ${actualDuration || 'none'}`);
    }
    const actualQty = authoritative?.quantity || postToolState?.quantity || null;
    const qtyOk = actualQty === qty;
    fields.quantity = { verified: qtyOk, evidence: actualQty || 'unknown' };
    if (!qtyOk) {
      settingsBlockers.push({ field: 'quantity', code: 'QUANTITY_MISMATCH', requested: qty, observed: actualQty, action: 'select requested quantity' });
      warnings.push(`Quantity read-back mismatch: requested ${qty}, UI shows ${actualQty || 'none'}`);
    }
    const expectedRefMode = hasFrames ? 'frames' : (mentionNames.length > 0 || resolvedUploads.length > 0 ? 'ingredients' : null);
    const actualRefMode = authoritative?.referenceMode || null;
    const refModeOk = !expectedRefMode || !actualRefMode || actualRefMode.toLowerCase() === expectedRefMode.toLowerCase();
    fields.referenceMode = { verified: refModeOk, evidence: actualRefMode || 'not_observed' };
    if (!refModeOk) {
      settingsBlockers.push({ field: 'referenceMode', code: 'REFERENCE_MODE_MISMATCH', requested: expectedRefMode, observed: actualRefMode, action: `switch reference mode to ${expectedRefMode}` });
      warnings.push(`Reference mode mismatch: requested ${expectedRefMode}, UI shows ${actualRefMode}`);
    }
    const settingsVerification = {
      requested: { mode: 'video', model, ratio, quality: wantQuality, duration: effectiveDuration, quantity: qty, referenceMode: expectedRefMode },
      actual: {
        mode: actualMode || null,
        model: actualModel || (effectiveModelOk ? model : null),
        duration: postToolState?.duration || null,
        quality: postToolState?.quality || null,
        ratio: postToolState?.ratio || null,
        quantity: postToolState?.quantity || null,
        referenceMode: actualRefMode,
      },
      verified: settingsBlockers.length === 0,
      fields,
      blockers: settingsBlockers,
    };

    // Fill prompt (scaffolded) + READ BACK to verify it actually landed.
    await promptInput.click();
    await promptInput.fill(prompt);
    await page.waitForTimeout(500);
    const filledText = await readEditorText(promptInput);
    const normalizedExpected = normalizePromptText(prompt);
    const normalizedActual = normalizePromptText(filledText);
    if (!normalizedActual || normalizedActual !== normalizedExpected) {
      await takeScreenshot(page, 'prompt-fill-unverified');
      throw new FlowError(ErrorCodes.UNKNOWN_UI_CHANGE,
        'Prompt fill could not be verified in the input (read-back mismatch). Refusing to continue with wrong/empty prompt.',
        { expected: prompt, actual: String(filledText) });
    }
    logger.info('Prompt fill verified via read-back', { chars: filledText.length });

    // P0-2: attach frames + reference uploads with read-back (previously
    // fire-and-forget with only a manual-slot warning). attachVerified gates
    // the live paid click below; prepare-only only warns.
    const frameNotes = [];
    const frameFiles = [...refPaths, ...resolvedUploads];
    let attachAccepted = 0;
    let attachVerified = true;
    const attachmentResults = {};
    if (hasFrames) {
      for (const [slot, file] of [['start', frameStart], ['end', endFrame]]) {
        if (!file) continue;
        const attach = referenceModeRes?.verified
          ? await attachVideoFrame(page, file, slot)
          : {verified:false, notes:['Frames mode selection failed; no frame upload attempted'], acknowledged:[]};
        attachmentResults[slot] = attach;
        attachAccepted += attach.inputAccepted || 0;
        attachVerified = attachVerified && attach.verified;
        frameNotes.push(...(attach.notes || []));
      }
    } else if (frameFiles.length > 0) {
      const attach = await attachReferenceFiles(page, promptInput, frameFiles, { label: 'frames' });
      attachmentResults.ingredients = attach;
      attachAccepted = attach.inputAccepted;
      attachVerified = attach.verified;
      frameNotes.push(...attach.notes);
      logger.info('Frames/references attach result', { accepted: attachAccepted, verified: attachVerified });
    }

    // Per-file stable identity AND placement proof. An uploaded ingredient
    // never counts as a start/end frame without its explicit slot acknowledgement.
    const frameVerification = {};
    const pushFrameEntry = (key, abs, slot = 'ingredients') => {
      if (!abs) return;
      const result = attachmentResults[slot];
      const ack = result?.acknowledged?.find(a => a.name === path.basename(abs));
      const verified = result?.verified === true && !!ack?.assetId && (slot === 'ingredients' || ack.slot === slot);
      frameVerification[key] = {
        requested: path.basename(abs),
        slot_detected: verified ? (slot === 'ingredients' ? 'ingredient' : slot) : 'unknown',
        assetId: ack?.assetId || null,
        upload_verified: result?.verified === true,
        verified,
      };
    };
    pushFrameEntry('start_frame', startFrame, 'start');
    pushFrameEntry('end_frame', endFrame, 'end');
    pushFrameEntry('anchor_frame', anchorFrame, 'start');
    resolvedUploads.forEach((f, i) => pushFrameEntry(`reference_images[${i}]`, f));

    // Insert "@" references — fail closed: zero inserts with required names blocks.
    let mentionResults = { inserted: [], failed: [] };
    if (mentionNames.length > 0) {
      mentionResults = await insertMentionReferences(page, promptInput, mentionNames);
      if (mentionResults.inserted.length === 0) {
        await takeScreenshot(page, 'mention-all-failed');
        throw new FlowError(ErrorCodes.UNKNOWN_UI_CHANGE,
          `None of the ${mentionNames.length} ingredient(s) could be inserted (${mentionNames.join(', ')}). Use flow_list_mention_options to discover exact @names; refusing mismatched paid generation.`,
          { requested: mentionNames, failed: mentionResults.failed });
      }
      if (mentionResults.failed.length > 0) {
        logger.warn('Some @ mention references could not be inserted', { failed: mentionResults.failed });
      }
      await page.waitForTimeout(300);
    }

    // Multi-shot plan (prepare-only): scaffold per-shot prompts, carry anchor forward.
    let shotPlan = null;
    if (Array.isArray(args.shots) && args.shots.length > 0) {
      if (args.shots.length > 6) {
        throw new FlowError(ErrorCodes.INVALID_PARAMS, 'shots supports max 6 per plan (Kling-style storyboard cap).');
      }
      shotPlan = args.shots.map((s, i) => ({
        index: i + 1,
        prompt: buildVideoPrompt({
          prompt: s.prompt,
          subject: s.subject ?? args.subject,
          setting: s.setting ?? args.setting,
          camera: s.camera ?? args.camera,
          style: s.style ?? args.style,
          model,
          audio: s.audio ?? args.audio,
          negative: s.negative ?? args.negative,
          includeStandardNegative: (s.include_standard_negative ?? args.include_standard_negative) === true,
        }),
        duration: s.duration ? (typeof s.duration === 'number' ? `${s.duration}s` : String(s.duration)) : effectiveDuration,
        anchor: i === 0 ? (anchorFrame || startFrame) : `shot-${i}-strongest-frame (carry forward)`,
      }));
    }

    // Ensure output dir exists for eventual downloads.
    let outputDir = null;
    try {
      outputDir = getOutputDir('video');
    } catch { /* ignore */ }

    // Video generation is paid — setup only, no click (unless explicitly confirmed)
    logger.info('Video generation setup complete — not clicking generate (paid feature)');
    await takeScreenshot(page, 'video-ready-to-generate');

    const qc = {
      prompt_scaffold: 'scene+action (+camera/style lines); optics in UI selectors',
      prompt_warnings: warnings,
      model_routing: `requested ${args.model || 'auto'} → ${model} (dynamic universe, from=${resolved.from})`,
      capability: caps,
      tool_state_before: preState,
      ui_verified: uiResult?.verified || [],
      ui_unverified: uiSkipped,
      frames: { start_frame: startFrame, end_frame: endFrame, anchor_frame: anchorFrame, uploads: resolvedUploads, notes: frameNotes },
      frame_verification: frameVerification,
      ingredients_qc: 'plain/segmented bg preferred; no extra subjects in location/style refs; prompt names each ingredient',
      shots: shotPlan,
      output_dir: outputDir,
    };

    const blockers = [...settingsBlockers];
    if (!attachVerified) {
      blockers.push({
        field: 'attachments',
        code: 'ATTACHMENT_UNVERIFIED',
        action: 'verify reference files upload and format',
      });
    }
    for (const [slot, frame] of Object.entries(frameVerification)) {
      if (frame && frame.verified !== true) {
        blockers.push({
          field: `frames.${slot}`,
          code: 'FRAME_SLOT_UNVERIFIED',
          requested: frame.requested,
          slot_detected: frame.slot_detected,
          action: `verify ${slot} slot attachment in Flow composer`,
        });
      }
    }
    if (mentionResults.failed.length > 0) {
      blockers.push({
        field: 'ingredients',
        code: 'INGREDIENTS_FAILED',
        failed: mentionResults.failed,
        action: 'use flow_list_mention_options to discover exact @names',
      });
    }

    const takeComposerDigest = takeBinding && await readTakeComposerDigest(page, settingsVerification.actual);
    if (takeBinding && !takeComposerDigest) {
      blockers.push({ field: 'take', code: 'TAKE_COMPOSER_UNVERIFIED', action: 'Verify the visible video editor settings and references, then prepare the shot again.' });
    }
    const preparationVerified = isVideoPreparationVerified({
      settingsVerified: settingsVerification.verified,
      attachVerified,
      frames: frameVerification,
      failedMentions: mentionResults.failed,
      failedSettings: settingsBlockers.map(b => b.field),
      blockers,
    });
    if (!preparationVerified) warnings.push('Preparation is unverified. Correct settings, reference uploads and slot assignments before generating.');

    if (args.confirm_generate === true && sessionSubmission) {
      assertUiCurrent(epoch);

      const pageHtml = await page.content().catch(() => '');
      let observedAccount = extractObservedAccount(pageHtml);
      if (!observedAccount && !pageHtml) {
        try {
          const fallbackHtml = await page.evaluate(() => document.documentElement?.outerHTML || '').catch(() => '');
          observedAccount = extractObservedAccount(fallbackHtml);
        } catch { /* ignore */ }
      }
      const safetySignal = detectSafetySignal({ html: pageHtml });
      if (safetySignal.tripped) {
        if (observedAccount || preAccountHint) {
          tripAccountCooldown(observedAccount || preAccountHint, safetySignal);
        }
        throw new FlowError(ErrorCodes.UNUSUAL_ACTIVITY_DETECTED,
          `Flow page shows a safety hold signal (${safetySignal.details}); generation halted to protect the account.`,
          { safetySignal });
      }
      if (observedAccount) {
        assertAccountActive(observedAccount);
      }

      const currentUrl = page.url() || '';
      const observedProjectId = extractProjectId(currentUrl);
      const verifiedSettings = settingsVerification?.verified ? settingsVerification.actual : null;

      const baselineIds = await page.evaluate(() => {
        const vids = Array.from(document.querySelectorAll('video'));
        const ids = [];
        vids.forEach(v => {
          const src = v.currentSrc || v.src || '';
          if (src) ids.push(src);
        });
        const imgs = Array.from(document.querySelectorAll('img'));
        imgs.forEach(i => {
          const src = i.src || '';
          const match = src.match(/media\.getMediaUrlRedirect\?name=([a-f0-9-]+)/);
          if (match) ids.push(match[1]);
        });
        return [...new Set(ids)];
      }).catch(() => []);
      const baseline = { ids: baselineIds, observedAt: Date.now() };

      const costText = await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll('*'));
        for (const el of els) {
          const text = (el.innerText || el.textContent || '').trim();
          if (/generating will use \d+ credits|\d+\s*credits?/i.test(text) && text.length < 60) {
            return text;
          }
        }
        return null;
      }).catch(() => null);

      let quote = null;
      if (costText) {
        const parsed = parseCostLabel(costText, { quantity: qty });
        if (parsed.state === 'known') {
          quote = {
            total: parsed.totalUpperBound,
            unit: parsed.unit,
            quantity: parsed.quantity,
            raw: parsed.raw,
            observedAt: Date.now(),
          };
        }
      }

      const requestPayload = {
        prompt,
        model,
        ratio,
        duration: effectiveDuration,
        quality: wantQuality,
        quantity: qty,
        type: 'video',
      };
      const submissionContext = await buildHandlerSubmissionContext({
        page,
        epoch,
        requestPayload,
        inputLocator: promptInput,
        refs: frameFiles,
        mentionNames,
      });

      const submitted = await executeDurableSubmission({
        page,
        epoch,
        opStore: sessionSubmission.opStore || createOperationStore(getFlowHome()),
        requestPayload,
        observedAccount,
        observedProjectId,
        verifiedSettings,
        refs: frameFiles,
        baseline,
        quote,
        ...submissionContext,
      });
      jobQueue.completeJob(job.id, submitted);
      return { ...submitted, jobId: job.id };
    }

    saveMetadata(job.id, {
      type: 'video',
      model,
      ratio,
      duration: effectiveDuration,
      requested_duration: requestedDuration,
      quality: args.quality || get('defaultQuality', '720p'),
      quantity: qty,
      prompt,
      raw_prompt: args.prompt.trim(),
      camera: args.camera,
      style: args.style,
      ingredients_requested: mentionNames,
      ingredients_inserted: mentionResults.inserted,
      ingredients_failed: mentionResults.failed,
      qc,
      status: preparationVerified ? 'ready_for_confirmation' : 'prepared_unverified',
      note: 'Video generation is a paid feature. Manual confirmation required to proceed.',
    });

    const finalHtml = await page.content().catch(() => '');
    const observedFinalAccount = extractObservedAccount(finalHtml);
    const finalSafetySignal = detectSafetySignal({ html: finalHtml });
    let finalCooldown = observedFinalAccount ? getAccountCooldown(observedFinalAccount) : preAccountCooldown;
    if (finalSafetySignal.tripped) {
      if (observedFinalAccount || preAccountHint) {
        finalCooldown = tripAccountCooldown(observedFinalAccount || preAccountHint, finalSafetySignal);
      }
      if (liveRun) {
        throw new FlowError(ErrorCodes.UNUSUAL_ACTIVITY_DETECTED,
          `Flow page shows a safety hold signal (${finalSafetySignal.details}); generation halted to protect the account.`,
          { safetySignal: finalSafetySignal, accountCooldown: finalCooldown });
      }
    }
    if (liveRun && observedFinalAccount) {
      assertAccountActive(observedFinalAccount);
    }
    if (finalCooldown?.active && !warnings.some(w => /safety cooldown/i.test(w))) {
      warnings.push(`Account "${finalCooldown.accountKey}" is in safety cooldown for ${finalCooldown.remainingSec}s (reason: ${finalCooldown.reason}). Paid submission is blocked until cooldown expires.`);
    }

    const explicitScriptId = args.scriptId ?? args.storyId ?? null;
    const currentProjectId = extractProjectId(page.url());
    let storyBudget = null;
    try {
      const boundStory = explicitScriptId
        ? getStory(explicitScriptId)
        : findStoryForProject({ projectId: currentProjectId, accountKey: observedFinalAccount });
      if (boundStory) {
        const spent = getReservedProjectCredits({
          account: boundStory.binding?.accountKey || observedFinalAccount,
          projectId: currentProjectId || boundStory.binding?.projectId,
        });
        storyBudget = evaluateStoryBudget(boundStory, { spentCredits: spent });
        if (storyBudget.exceedsAllocatedBudget || storyBudget.requiresRateEstimate) {
          warnings.push(storyBudget.question);
        }
      }
    } catch (e) {
      if (explicitScriptId) throw e;
    }

    let take = null;
    if (takeBinding && preparationVerified) {
      assertTakeScope(takeBinding, page.url(), observedFinalAccount);
      resolveTakeBinding(takeBinding, { current: true });
      saveTakePreparation(takeBinding, { jobId: job.id, quantity: qty });
      take = { scriptId: takeBinding.scriptId, revisionId: takeBinding.revisionId, shotId: takeBinding.shotId, jobId: job.id };
    }

    jobQueue.completeJob(job.id, {
      status: preparationVerified ? 'ready_for_confirmation' : 'prepared_unverified',
      type: 'video',
      jobId: job.id,
      ...(take ? { take, takeComposerDigest } : {}),
      ...(explicitScriptId ? { scriptId: explicitScriptId } : {}),
      ...(storyBudget ? { storyBudget } : {}),
      account: observedFinalAccount,
      model_used: model,
      ratio,
      duration: effectiveDuration,
      requested_duration: requestedDuration,
      quantity: qty,
      prompt,
      camera: args.camera,
      style: args.style,
      ingredients_inserted: mentionResults.inserted,
      ingredients_failed: mentionResults.failed,
      frames: { start_frame: startFrame, end_frame: endFrame, anchor_frame: anchorFrame },
      frame_verification: frameVerification,
      shots: shotPlan,
      shots_plan_only: Boolean(shotPlan && shotPlan.length > 0),
      shots_notice: (shotPlan && shotPlan.length > 0)
        ? 'Legacy shots[] parameter is plan-only metadata. Individual shot takes are not executed in this handler.'
        : null,
      blockers,
      diagnostics: {
        requested: settingsVerification.requested,
        actual: settingsVerification.actual,
        verified: settingsVerification.verified,
        blockers,
        warnings,
        attempts: barSets,
        screenshot: await takeScreenshot(page, 'video-ready'),
      },
      settings_verification: settingsVerification,
      qc_warnings: warnings,
      frame_notes: frameNotes,
      ...(finalCooldown?.active ? { accountCooldown: finalCooldown } : {}),
      message: (preparationVerified
        ? 'Video prompt and settings verified. Not submitted; confirmation uses credits.'
        : 'Video prompt prepared, but verification is incomplete. Do not generate until the reported issues are corrected.') +
        (warnings.length ? ` Warnings: ${warnings.join(' | ')}` : ''),
      screenshot: await takeScreenshot(page, 'video-ready'),
    });

    assertUiCurrent(epoch);
    return jobQueue.getJob(job.id).result;
    }); // end withUiTransaction

    if (prepared.status === 'submitted') {
      return prepared;
    }

    if (args.confirm_generate === true) {
      if (prepared.status === 'ready_for_confirmation') {
        return await commitPreparedGeneration({
          job_id: prepared.jobId,
          max_credits: args.max_credits,
          wait_ms: args.wait_ms || 2000,
          scriptId: prepared.scriptId || args.scriptId || args.storyId,
        });
      }
      throw new FlowError(ErrorCodes.MANUAL_VERIFICATION_REQUIRED,
        `Video preparation is unverified (${(prepared.blockers || []).map(b => b.message || b.field).join('; ') || 'unverified settings or attachments'}). No Generate click made.`,
        { prepared });
    }

    return prepared;
  } catch (err) {
    try {
      await takeScreenshot(getPage(), 'generate-video-error');
    } catch (screenshotErr) {
      logger.warn('Could not take error screenshot (browser likely disconnected)', { error: screenshotErr.message });
    }
    jobQueue.failJob(job.id, err);
    throw err;
  }
}
