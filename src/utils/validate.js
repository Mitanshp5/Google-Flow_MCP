import { z } from 'zod';
import { FlowError, ErrorCodes } from './errors.js';
import { VALID_ASPECT_RATIOS } from '../script/schema.js';
import { SHOT_SOURCE_KINDS } from '../script/budget.js';
import { CLAIM_REVIEW_STATES, CLAIM_USE_KINDS } from '../script/claims.js';
import { REVIEW_DIMENSIONS, FACTUAL_CATEGORIES, CORRECTION_TRACKS } from '../media/video-reviewer.js';

function fmtError(e) {
  try {
    return e.issues?.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ') || e.message;
  } catch {
    return String(e?.message || e);
  }
}

export function parseOrThrow(schema, args, toolName) {
  const res = schema.safeParse(args ?? {});
  if (!res.success) {
    throw new FlowError(
      ErrorCodes.INVALID_PARAMS,
      `Invalid params for ${toolName}: ${fmtError(res.error)}`,
      { issues: res.error.issues }
    );
  }
  return res.data;
}

const nonEmpty = (label) => z.string().trim().min(1, `${label} must not be empty`).max(8000);

const exactId = (label, max) => z.string().min(1, `${label} is required`).max(max)
  .refine(v => v === v.trim() && v.trim().length > 0, { message: `${label} must be exact (no leading/trailing whitespace)` });

const storyboardText = z.string().min(1).regex(/\S/, 'Must contain a non-whitespace character');
const storyboardBrief = z.object({
  title: storyboardText,
  aspectRatio: z.enum(VALID_ASPECT_RATIOS),
  fps: z.union([
    z.number().positive(),
    z.object({ num: z.number().int().positive(), den: z.number().int().positive() }).passthrough(),
  ]).optional().describe('Defaults to 24 frames per second.'),
  targetDurationSec: z.number().positive(),
  videoModel: storyboardText.optional(),
}).passthrough();
const storyboardBinding = z.object({
  accountKey: storyboardText.optional(),
  projectId: storyboardText.optional(),
}).passthrough();
const storyboardEntity = z.object({ id: storyboardText }).passthrough();
const storyboardBible = z.object({
  locations: z.array(storyboardEntity).min(1),
  characters: z.array(storyboardEntity).optional(),
  props: z.array(storyboardEntity).optional(),
}).passthrough();
const storyboardScenes = z.array(z.object({
  id: storyboardText,
  locationId: storyboardText.describe('ID of a declared bible location.'),
}).passthrough()).min(1);
const storyboardClaims = z.array(z.object({
  id: storyboardText,
  statement: storyboardText,
  source: z.object({
    reference: storyboardText,
    locator: storyboardText.describe('Dataset row or cells, interview timestamp, publication page or other precise locator.'),
    version: storyboardText.optional().describe('Revision or fingerprint for a source that can change in place.'),
  }),
  reviewState: z.enum(CLAIM_REVIEW_STATES).optional(),
}));
const storyboardClaimUse = z.object({
  id: storyboardText,
  kind: z.enum(CLAIM_USE_KINDS),
  text: storyboardText,
  claimIds: z.array(storyboardText).min(1),
  startFrame: z.number().int().nonnegative().optional().describe('Start frame relative to the trimmed shot. Defaults to its first frame.'),
  endFrame: z.number().int().positive().optional().describe('Exclusive end frame relative to the trimmed shot. Defaults to its end.'),
  reviewState: z.enum(CLAIM_REVIEW_STATES).optional(),
});
const storyboardShots = z.array(z.object({
  id: storyboardText,
  sceneId: storyboardText.describe('ID of a declared scene.'),
  plannedSourceFrames: z.number().int().positive().optional().describe('Preferred source timing at the story frame rate.'),
  sourceDurationSec: z.number().positive().optional().describe('Legacy source timing in seconds.'),
  trim: z.object({ inFrame: z.number().int().nonnegative(), outFrame: z.number().int().positive() }).passthrough().optional(),
  transitionHandles: z.object({
    headFrames: z.number().int().nonnegative().optional(),
    tailFrames: z.number().int().nonnegative().optional(),
  }).passthrough().optional(),
  sourceKind: z.enum(SHOT_SOURCE_KINDS).optional().describe('Defaults to generated_video. The other source kinds incur zero video generation credits.'),
  model: storyboardText.optional(),
  quantity: z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)]).optional().describe('Number of generated takes to budget. Defaults to one.'),
  estimatedCredits: z.union([z.number().nonnegative(), z.string()]).optional().describe('Creator estimate per generated take. Live confirmation still requires a verified quote.'),
  claimUses: z.array(storyboardClaimUse).optional().describe('Editorial uses of registered claims on the trimmed shot.'),
}).passthrough().refine((shot) => shot.plannedSourceFrames !== undefined || shot.sourceDurationSec !== undefined, {
  message: 'Provide plannedSourceFrames or sourceDurationSec',
  path: ['plannedSourceFrames'],
}).meta({
  anyOf: [{ required: ['plannedSourceFrames'] }, { required: ['sourceDurationSec'] }],
})).min(1);

export const schemas = {
  flow_review_video: z.object({
    shotId: z.string().min(1).optional(),
    dimensions: z.object(Object.fromEntries(REVIEW_DIMENSIONS.map(key => [key, z.number().min(0).max(10)]))),
    findings: z.array(z.object({
      description: z.string().trim().min(1), severity: z.enum(['LOW','MEDIUM','HIGH','CRITICAL']),
      category: z.enum(FACTUAL_CATEGORIES).optional(), track: z.enum(CORRECTION_TRACKS).optional(),
      observed: z.string().optional(), expected: z.string().optional(),
      startSec: z.number().nonnegative().optional(), endSec: z.number().positive().optional(),
      status: z.enum(['open','verified_corrected']).optional(),
    }).refine(f => (f.startSec === undefined && f.endSec === undefined) || f.endSec > f.startSec,
      'Supply both startSec and endSec for a positive review interval')).optional(),
    notes: z.string().optional(),
  }),
  flow_connect: z.object({
    headless: z.boolean().optional().default(false),
    open_flow: z.boolean().optional().default(true),
    cdpPort: z.number().int().min(1).max(65535).optional().describe('CDP port of an already-open Chrome (see flow_list_browser_targets). Defaults to config.'),
  }).passthrough(),

  flow_status: z.object({
    full: z.boolean().optional().default(false),
  }).passthrough(),

  flow_discover_ui: z.object({
    page: z.string().trim().min(1).max(64).optional().default('main'),
    project_name: z.string().trim().max(200).optional(),
    campaign: z.string().trim().max(200).optional(),
    url: z.string().trim().max(2000).optional(),
    waitFor: z.number().optional(),
  }).passthrough(),

  flow_generate_image: z.object({
    prompt: nonEmpty('prompt'),
    model: z.string().trim().max(100).optional(),
    auto_confirm: z.boolean().optional().default(false),
    max_credits: z.number().finite().min(0).max(1000).optional(),
    ratio: z.string().trim().max(16).optional(),
    reference_images: z.array(z.string().max(1024)).max(8).optional(),
    ingredients: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    use_character: z.string().trim().max(200).optional(),
    use_scene: z.string().trim().max(200).optional(),
    project_name: z.string().trim().max(200).optional(),
    campaign: z.string().trim().max(200).optional(),
    quantity: z.number().int().min(1).max(4).optional(),
  }).passthrough(),

  flow_generate_video: z.object({
    prompt: nonEmpty('prompt').describe('Scene + action. Keep technical optics (focal length, aperture, lens specifications) out — those are UI selectors. Camera movement (dolly, orbit, tracking shot) and cinematic staging are supported in the prompt or camera parameter.'),
    // Model names are dynamic (flow_list_models refreshes from Flow UI at launch).
    // Handler resolves against the live universe; unknown names fail with the live list.
    model: z.string().trim().min(1).max(100).optional().describe('Video model name (see flow_list_models) or auto (= Omni 1.1 Flash cheap default). Veo Quality finals, Veo Fast/Lite tests (~20 credits). Quality blocks ingredients/extend.'),
    ratio: z.enum(['16:9', '9:16']).optional().describe('Video aspect ratio.'),
    duration: z.union([z.enum(['4s', '6s', '8s', '10s']), z.number().int().min(1).max(30)]).optional().describe('Clip length (4s, 6s, 8s, 10s). Ingredients to Video typically requires 8s depending on model capability.'),
    quality: z.enum(['360p', '720p']).optional().describe('Video resolution toggle in settings.'),
    camera: z.string().trim().max(300).optional().describe('Camera move in plain terms: push-in, pull-back, pan, tilt, orbit, tracking shot. Kept separate from subject motion.'),
    style: z.string().trim().max(300).optional().describe('Look/mood/lighting. Location/style refs should not contain extra subjects.'),
    subject: z.string().trim().max(500).optional(),
    setting: z.string().trim().max(400).optional(),
    audio: z.object({
      sfx: z.string().trim().max(300).optional(),
      ambient: z.string().trim().max(300).optional(),
      allowMusic: z.boolean().optional(),
      allowVoice: z.boolean().optional(),
      force: z.boolean().optional(),
      voiceProfiles: z.array(z.object({
        name: z.string().trim().min(1).max(120),
        voiceDescription: z.string().trim().min(1).max(300),
      }).passthrough()).max(8).optional(),
    }).passthrough().optional(),
    negative: z.string().trim().max(300).optional(),
    include_standard_negative: z.boolean().optional().default(false),
    start_frame: z.string().max(1024).optional().describe('Local image path for first-frame anchor (hero frame). Plain background preferred.'),
    end_frame: z.string().max(1024).optional().describe('Local image path for last-frame anchor. Shares lighting/framing with start frame.'),
    hero_frame: z.string().max(1024).optional().describe('Alias for start_frame: locked still (lighting/composition/face visible) before animate.'),
    shots: z.array(z.object({
      prompt: z.string().trim().min(1).max(2000),
      duration: z.union([z.enum(['4s', '6s', '8s', '10s']), z.number().int().min(1).max(30)]).optional(),
    }).passthrough()).max(6).optional().describe('Multi-shot plan (2-6). Each shot prepared in order; carry-forward anchor across shots.'),
    anchor_frame: z.string().max(1024).optional().describe('Strongest prior output frame carried as continuity anchor.'),
    reference_images: z.array(z.string().max(1024)).max(8).optional(),
    ingredients: z.array(z.string().trim().min(1).max(200)).max(3).optional().describe('Project @names (max 3, typically 8s for Ingredients mode). Use flow_list_mention_options first.'),
    use_character: z.string().trim().max(200).optional(),
    use_scene: z.string().trim().max(200).optional(),
    project_name: z.string().trim().max(200).optional(),
    campaign: z.string().trim().max(200).optional(),
    quantity: z.number().int().min(1).max(4).optional().describe('Variants for compare-pick-refine; test at low res, re-render winner.'),
    auto_confirm: z.boolean().optional().default(false),
    confirm_generate: z.boolean().optional().default(false).describe('LIVE PAID CLICK via the shared server-side commit authority. When true: verifies full UI settings & attachments, quotes credits, checks story/project budget, and submits. Default false = prepare-only.'),
    max_credits: z.number().finite().min(0).max(1000).optional(),
    scriptId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
    revisionId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
    shotId: z.string().min(1).regex(/\S/).optional(),
    project_url: z.string().trim().max(2000).optional().describe('Direct Flow /project/ URL — wins over name/campaign matching.'),
  }).passthrough().superRefine((value, ctx) => {
    if (value.revisionId === undefined && value.shotId === undefined) return;
    for (const field of ['scriptId', 'revisionId', 'shotId']) {
      if (value[field] === undefined) ctx.addIssue({ code: 'custom', path: [field], message: `${field} is required for tracked takes` });
    }
  }),

  flow_create_character: z.object({
    name: nonEmpty('name'),
    description: nonEmpty('description'),
    archetype: z.string().trim().max(100).optional().describe('Starter card to pick first (The Eccentric, The Professional, The Wildcard, The Familiar, The Wicked, The Fantastical).'),
    reference_images: z.array(z.string().max(1024)).max(8).optional(),
    reference_image: z.string().max(1024).optional(),
    model: z.string().trim().max(100).optional(),
    project_name: z.string().trim().max(200).optional(),
    campaign: z.string().trim().max(200).optional(),
    auto_confirm: z.boolean().optional().default(false),
    max_credits: z.number().finite().min(0).max(1000).optional(),
  }).passthrough(),

  flow_import_character: z.object({
    file_path: nonEmpty('file_path'),
    project_name: z.string().trim().max(200).optional(),
    campaign: z.string().trim().max(200).optional(),
  }).passthrough(),

  flow_use_tool: z.object({
    tool_name: z.string().trim().min(1).max(100).optional(),
    name: z.string().trim().min(1).max(100).optional(),
    params: z.record(z.string(), z.any()).optional(),
    project_name: z.string().trim().max(200).optional(),
    campaign: z.string().trim().max(200).optional(),
    auto_confirm: z.boolean().optional().default(false),
  }).passthrough().refine(
    (v) => (v.tool_name && v.tool_name.trim()) || (v.name && v.name.trim()),
    { message: 'tool_name is required', path: ['tool_name'] }
  ),

  flow_open: z.object({
    url: z.string().trim().max(2000).optional(),
    waitFor: z.number().optional(),
  }).passthrough(),

  flow_download_latest: z.object({
    asset_id: z.string().min(1).max(200).optional(),
    assetId: z.string().min(1).max(200).optional(),
    project_url: z.string().regex(/^https:\/\/flow\.google\.com\/project\/[A-Za-z0-9_-]+\/?$/, 'Expected an exact Flow project root URL').optional(),
  }).passthrough(),

  flow_take: z.object({
    action: z.enum(['candidates', 'approve', 'get']),
    scriptId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    revisionId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    shotId: z.string().min(1).regex(/\S/),
    jobId: z.string().regex(/^[a-f0-9]{8}$/),
    assetId: exactId('assetId', 200).optional(),
  }).strict().superRefine((value, ctx) => {
    if ((value.action === 'approve') !== (value.assetId !== undefined)) {
      ctx.addIssue({ code: 'custom', path: ['assetId'], message: 'assetId is required only for approve' });
    }
  }),

  flow_screenshot: z.object({
    name: z.string().trim().min(1).max(80).optional().default('manual'),
  }).passthrough(),

  flow_queue_status: z.object({
    history_limit: z.number().int().min(1).max(100).optional().default(5),
  }).passthrough(),

  project_scoped: z.object({
    project_name: z.string().trim().max(200).optional(),
    campaign: z.string().trim().max(200).optional(),
    project_url: z.string().trim().max(2000).optional(),
  }).passthrough(),

  flow_create_project: z.object({
    name: z.string().trim().min(1).max(200).optional().describe('Name for the brand-new project (never reuses/renames an existing one).'),
    campaign: z.string().trim().max(200).optional(),
  }).passthrough(),

  flow_list_browser_targets: z.object({}).passthrough(),

  flow_list_projects: z.object({}).passthrough(),

  flow_generate_confirm: z.object({
    job_id: z.string().trim().min(1).max(64).optional().describe('Prepared ready_for_confirmation job to live-click Generate for.'),
    jobId: z.string().trim().min(1).max(64).optional(),
    max_credits: z.number().min(0).max(1000).optional().describe('Optional per-submission ceiling for paid video generation (image & character generation are free, never credit-blocked).'),
    scriptId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
    wait_ms: z.number().int().min(1000).max(600000).optional().default(2000).describe('Post-click watch, default 2s, ceiling 30s. Characters return immediately for renaming. Verify remote output before downloading; never blindly resubmit.'),
  }).passthrough().refine((v) => (v.job_id && v.job_id.trim()) || (v.jobId && v.jobId.trim()),
    { message: 'job_id is required', path: ['job_id'] }),

  flow_rename_image: z.object({
    name: z.string().trim().min(1).max(200).optional(),
    asset_id: z.string().trim().min(1).max(200).optional(),
    new_name: z.string().trim().min(1).max(200),
    project_name: z.string().trim().max(200).optional(),
    campaign: z.string().trim().max(200).optional(),
    project_url: z.string().trim().max(2000).optional(),
  }).refine(v => v.name || v.asset_id, { message: 'name or asset_id is required' }),

  flow_rename_character: z.object({
    name: z.string().trim().min(1).max(200).optional().describe('Current character name as shown on its card.'),
    character_id: z.string().trim().min(1).max(200).optional(),
    new_name: nonEmpty('new_name'),
    project_name: z.string().trim().max(200).optional(),
    campaign: z.string().trim().max(200).optional(),
    project_url: z.string().trim().max(2000).optional(),
  }).passthrough().refine((v) => (v.name && v.name.trim()) || (v.character_id && v.character_id.trim()),
    { message: 'name (or character_id) is required', path: ['name'] }),

  flow_story_create: z.object({
    storyId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, 'storyId must be a valid identifier').optional(),
    brief: z.record(z.string(), z.any()),
    binding: z.record(z.string(), z.any()).optional(),
    policy: z.record(z.string(), z.any()).optional(),
    allocatedBudget: z.number().int().min(0).max(100000).optional(),
    governance: z.record(z.string(), z.any()).optional(),
    bible: z.record(z.string(), z.any()),
    scenes: z.array(z.record(z.string(), z.any())).optional(),
    shots: z.array(z.record(z.string(), z.any())).optional(),
    accountKey: z.string().optional(),
    projectId: z.string().optional(),
  }).passthrough(),

  flow_story_update: z.object({
    storyId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, 'storyId must be a valid identifier'),
    expectedRevision: z.number().int().min(1, 'expectedRevision must be a positive integer'),
    patch: z.record(z.string(), z.any()).optional(),
    allocatedBudget: z.number().int().min(0).max(100000).optional(),
    accountKey: z.string().optional(),
    projectId: z.string().optional(),
  }).passthrough(),

  flow_story_status: z.object({
    storyId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, 'storyId must be a valid identifier'),
    accountKey: z.string().optional(),
    projectId: z.string().optional(),
  }).passthrough(),

  flow_story_review: z.object({
    storyId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, 'storyId must be a valid identifier'),
    expectedRevision: z.number().int().min(1, 'expectedRevision must be a positive integer'),
    nodeId: z.string().trim().min(1, 'nodeId is required'),
    nodeDigest: z.string().trim().min(1, 'nodeDigest is required'),
    reviewer: z.string().trim().min(1, 'reviewer is required'),
    decision: z.enum(['approve', 'reject', 'revise', 'reset']).optional(),
    notes: z.string().optional(),
    action: z.enum(['score_candidate', 'select_reference', 'reference_pack']).optional(),
    candidateId: exactId('candidateId', 64).optional(),
    candidateHash: exactId('candidateHash', 256).optional(),
    expectedReferenceRevision: z.number().int().min(0).optional(),
    expectedPackRevision: z.number().int().min(0).optional(),
    reason: z.string().trim().min(1).max(2000).optional(),
    gates: z.record(z.string(), z.any()).optional(),
    ratings: z.record(z.string(), z.any()).optional(),
    confidences: z.record(z.string(), z.any()).optional(),
    rubricVersion: z.string().trim().min(1).max(100).optional(),
    weights: z.record(z.string(), z.any()).optional(),
    consideredCandidateIds: z.array(z.string().min(1).max(64)).max(20).optional(),
  }).passthrough().superRefine((v, ctx) => {
    if (!v.action && v.decision === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'decision is required when no W09 action is given', path: ['decision'] });
    }
  }),

  flow_script_create: z.object({
    scriptId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, 'scriptId must be a valid identifier').optional(),
    brief: storyboardBrief,
    binding: storyboardBinding.optional(),
    policy: z.record(z.string(), z.any()).optional(),
    allocatedBudget: z.number().int().min(0).max(100000).optional(),
    governance: z.record(z.string(), z.any()).optional(),
    bible: storyboardBible,
    scenes: storyboardScenes,
    shots: storyboardShots,
    claims: storyboardClaims.optional(),
    accountKey: storyboardText.optional(),
    projectId: storyboardText.optional(),
  }).passthrough().superRefine((input, ctx) => {
    for (const field of ['accountKey', 'projectId']) {
      if (!(input.binding?.[field] ?? input[field])) {
        ctx.addIssue({ code: 'custom', message: `Provide ${field} here or under binding.`, path: [field] });
      }
    }
  }).meta({
    allOf: ['accountKey', 'projectId'].map((field) => ({
      anyOf: [
        { required: [field] },
        { required: ['binding'], properties: { binding: { required: [field] } } },
      ],
    })),
  }),

  flow_script_update: z.object({
    scriptId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, 'scriptId must be a valid identifier'),
    expectedRevision: z.number().int().min(1, 'expectedRevision must be a positive integer'),
    patch: z.object({
      brief: storyboardBrief.partial().optional(),
      bible: storyboardBible.partial().optional(),
      scenes: storyboardScenes.optional(),
      shots: storyboardShots.optional(),
      claims: storyboardClaims.optional().describe('Complete replacement claim register. Preserve IDs used by shots.'),
      allocatedBudget: z.number().int().nonnegative().optional(),
    }).passthrough().optional(),
    allocatedBudget: z.number().int().min(0).max(100000).optional(),
    accountKey: z.string().optional(),
    projectId: z.string().optional(),
  }).passthrough(),

  flow_script_status: z.object({
    scriptId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, 'scriptId must be a valid identifier'),
    accountKey: z.string().optional(),
    projectId: z.string().optional(),
  }).passthrough(),

  flow_script_review: z.object({
    scriptId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, 'scriptId must be a valid identifier'),
    expectedRevision: z.number().int().min(1, 'expectedRevision must be a positive integer'),
    nodeId: z.string().trim().min(1, 'nodeId is required'),
    nodeDigest: z.string().trim().min(1, 'nodeDigest is required'),
    reviewer: z.string().trim().min(1, 'reviewer is required'),
    decision: z.enum(['approve', 'reject', 'revise', 'reset']).optional(),
    notes: z.string().optional(),
    action: z.enum(['score_candidate', 'select_reference', 'reference_pack']).optional(),
    candidateId: exactId('candidateId', 64).optional(),
    candidateHash: exactId('candidateHash', 256).optional(),
    expectedReferenceRevision: z.number().int().min(0).optional(),
    expectedPackRevision: z.number().int().min(0).optional(),
    reason: z.string().trim().min(1).max(2000).optional(),
    gates: z.record(z.string(), z.any()).optional(),
    ratings: z.record(z.string(), z.any()).optional(),
    confidences: z.record(z.string(), z.any()).optional(),
    rubricVersion: z.string().trim().min(1).max(100).optional(),
    weights: z.record(z.string(), z.any()).optional(),
    consideredCandidateIds: z.array(z.string().min(1).max(64)).max(20).optional(),
  }).passthrough().superRefine((v, ctx) => {
    // Conditional review contract (no parity exception): legacy no-action
    // review still requires a decision; typed W09 actions use reviewer/reason
    // instead of decision.
    if (!v.action && v.decision === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'decision is required when no W09 action is given', path: ['decision'] });
    }
  }),

  flow_script_run: z.object({
    scriptId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    expectedRevision: z.number().int().min(1),
    stage: z.enum(['references', 'image-candidates', 'review-artifacts']),
    nodeId: exactId('nodeId', 128),
    nodeDigest: exactId('nodeDigest', 256),
    model: exactId('model', 100),
    ratio: z.enum(VALID_ASPECT_RATIOS),
    quantity: z.number().int().min(1).max(4),
    candidateLimit: z.number().int().min(1),
    timeBudgetSec: z.number().finite().positive(),
    source: z.enum(['local_import']).optional(),
    files: z.array(z.object({
      path: z.string().min(1).max(2048),
      rights: z.enum(['owned', 'licensed', 'synthetic', 'fair_use']),
      rightsNote: z.string().max(500).optional(),
    }).passthrough()).max(4).optional(),
    minWidth: z.number().int().min(1).optional(),
    minHeight: z.number().int().min(1).optional(),
    jobId: exactId('jobId', 64).optional(),
  }).passthrough(),
  flow_story_run: z.object({
    storyId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    expectedRevision: z.number().int().min(1),
    stage: z.enum(['references', 'image-candidates', 'review-artifacts']),
    nodeId: exactId('nodeId', 128),
    nodeDigest: exactId('nodeDigest', 256),
    model: exactId('model', 100),
    ratio: z.enum(VALID_ASPECT_RATIOS),
    quantity: z.number().int().min(1).max(4),
    candidateLimit: z.number().int().min(1),
    timeBudgetSec: z.number().finite().positive(),
    source: z.enum(['local_import']).optional(),
    files: z.array(z.object({
      path: z.string().min(1).max(2048),
      rights: z.enum(['owned', 'licensed', 'synthetic', 'fair_use']),
      rightsNote: z.string().max(500).optional(),
    }).passthrough()).max(4).optional(),
    minWidth: z.number().int().min(1).optional(),
    minHeight: z.number().int().min(1).optional(),
    jobId: exactId('jobId', 64).optional(),
  }).passthrough(),
  flow_script_resume: z.object({
    scriptId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    jobId: exactId('jobId', 64),
    expectedRevision: z.number().int().min(1),
  }).passthrough(),
  flow_story_resume: z.object({
    storyId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    jobId: exactId('jobId', 64),
    expectedRevision: z.number().int().min(1),
  }).passthrough(),
};

