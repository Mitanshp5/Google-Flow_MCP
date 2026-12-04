import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { handleToolCall, TOOL_DEFINITIONS } from '../src/index.js';
import { initRuntimeDirs } from '../src/storage/runtime-store.js';
import { assertStoryVideoSpendAllowed } from '../src/script/budget.js';
import { getScriptDir } from '../src/script/store.js';

const storyboardExample = JSON.parse(fs.readFileSync(
  new URL('../skills/google-flow-production/templates/tool-calls.json', import.meta.url), 'utf8',
)).find((example) => example.tool === 'flow_script_create').arguments;

describe('W08 MCP Story Tools End-to-End Dispatcher Flow', () => {
  let tmpDir;
  let originalFlowHome;

  beforeEach(() => {
    originalFlowHome = process.env.FLOW_HOME;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-story-tools-test-'));
    process.env.FLOW_HOME = tmpDir;
    initRuntimeDirs(tmpDir);
  });

  afterEach(() => {
    if (originalFlowHome !== undefined) {
      process.env.FLOW_HOME = originalFlowHome;
    } else {
      delete process.env.FLOW_HOME;
    }
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  async function callTool(name, args) {
    const raw = await handleToolCall(name, args);
    return JSON.parse(raw.content[0].text);
  }

  it('publishes and runs the one-shot planning example with field-specific validation', async () => {
    const { inputSchema } = TOOL_DEFINITIONS.find((definition) => definition.name === 'flow_script_create');
    expect(inputSchema.required).toEqual(['brief', 'bible', 'scenes', 'shots']);
    expect(inputSchema.properties.bible.properties.locations.items.required).toEqual(['id']);
    expect(inputSchema.properties.scenes.items).toMatchObject({
      type: 'object', required: ['id', 'locationId'],
    });
    expect(inputSchema.properties.shots.items).toMatchObject({
      type: 'object', required: ['id', 'sceneId'],
      anyOf: [{ required: ['plannedSourceFrames'] }, { required: ['sourceDurationSec'] }],
    });
    expect(inputSchema.allOf).toEqual(['accountKey', 'projectId'].map((field) => ({
      anyOf: [
        { required: [field] },
        { required: ['binding'], properties: { binding: { required: [field] } } },
      ],
    })));

    const created = await callTool('flow_script_create', storyboardExample);
    expect(created.timeline).toMatchObject({ totalUsableFrames: 192, totalDurationSec: 8 });
    expect(created.story.shots[0].usableDurationSec).toBe(8);
    const { binding, ...unbound } = storyboardExample;
    const legacyTiming = { id: 'chart', sceneId: 'lesson', sourceDurationSec: 8 };
    await expect(callTool('flow_script_create', { ...unbound, ...binding, shots: [legacyTiming] }))
      .resolves.toMatchObject({ timeline: { totalUsableFrames: 192, totalDurationSec: 8 } });
    await expect(callTool('flow_script_create', { ...unbound, scriptId: 'unbound' }))
      .rejects.toMatchObject({
        code: 'INVALID_PARAMS',
        details: { issues: [
          expect.objectContaining({ path: ['accountKey'] }),
          expect.objectContaining({ path: ['projectId'] }),
        ] },
      });
    await expect(callTool('flow_script_create', { ...storyboardExample, scriptId: 'bad-card', shots: ['chart'] }))
      .rejects.toMatchObject({
        code: 'INVALID_PARAMS',
        details: { issues: [expect.objectContaining({ path: ['shots', 0] })] },
      });
    expect(fs.existsSync(getScriptDir('unbound', tmpDir))).toBe(false);
    expect(fs.existsSync(getScriptDir('bad-card', tmpDir))).toBe(false);
  });

  it('budgets mixed media, alternative takes, and unknown video models separately', async () => {
    const baseShot = storyboardExample.shots[0];
    const shots = [
      { ...baseShot, id: 'title', sourceKind: 'supplied_still' },
      { ...baseShot, id: 'cutaway', sourceKind: 'generated_video' },
      { ...baseShot, id: 'chart', sourceKind: 'local_graphic' },
    ];
    const created = await callTool('flow_script_create', { ...storyboardExample, shots });
    expect(created.budget.estimatedRequiredCredits).toBe(10);
    expect(created.budget.perShotEstimate).toMatchObject([
      { shotId: 'title', quantity: 0, estimatedCredits: 0, rateSource: 'local_asset' },
      { shotId: 'cutaway', quantity: 1, estimatedCredits: 10, rateProvisional: true },
      { shotId: 'chart', quantity: 0, estimatedCredits: 0, rateSource: 'local_asset' },
    ]);

    shots[1].quantity = 2;
    const alternatives = await callTool('flow_script_update', {
      scriptId: created.scriptId, expectedRevision: created.revision, patch: { shots },
    });
    expect(alternatives.budget.estimatedRequiredCredits).toBe(20);

    shots[1].model = 'Veo 9.0 - Fast';
    shots[2].sourceKind = 'reused_clip';
    const unknown = await callTool('flow_script_update', {
      scriptId: created.scriptId, expectedRevision: alternatives.revision, patch: { shots },
    });
    expect(unknown.budget).toMatchObject({
      knownEstimatedCredits: 0,
      estimatedRequiredCredits: null,
      unknownRateShotIds: ['cutaway'],
      requiresRateEstimate: true,
      canSpendVideoCredits: false,
    });
    expect(unknown.budget.perShotEstimate[1]).toMatchObject({
      creditsPerTake: null, estimatedCredits: null, rateSource: 'unknown_model_rate',
    });
    expect(unknown.nextActions[0]).toMatchObject({ action: 'resolve_video_rates', shotIds: ['cutaway'] });
    expect(() => assertStoryVideoSpendAllowed(unknown.story, { plannedSpendCredits: 15 })).toThrow(/unresolved video rates/i);

    shots[1].estimatedCredits = 15;
    const resolved = await callTool('flow_script_update', {
      scriptId: created.scriptId, expectedRevision: unknown.revision, patch: { shots },
    });
    expect(resolved.budget.estimatedRequiredCredits).toBe(30);
    expect(resolved.budget.perShotEstimate[1]).toMatchObject({
      rateSource: 'explicit_shot_estimate', rateProvisional: true,
    });
    expect(() => assertStoryVideoSpendAllowed(resolved.story, { spentCredits: 40, plannedSpendCredits: 15 }))
      .toThrow(/allocated budget of 50 credits exceeded/i);
  });

  it('preserves the approved cutaway while a revised claim flags its label, narration, and caption', async () => {
    const baseShot = storyboardExample.shots[0];
    const claims = [{
      id: 'group-b-count', statement: 'Group B has 12 responses.', reviewState: 'approved',
      source: { reference: 'responses.csv', locator: 'Group B, Responses column', version: 'first count' },
    }];
    const claimUses = [
      { id: 'count-label', kind: 'label', text: '12' },
      { id: 'takeaway', kind: 'narration', text: 'The second group has four more.' },
      { id: 'takeaway-cue', kind: 'caption', text: 'The second group has four more.', startFrame: 48, endFrame: 144 },
    ].map((use) => ({ ...use, claimIds: ['group-b-count'], reviewState: 'approved' }));
    const shots = [
      { ...baseShot, id: 'title', sourceKind: 'supplied_still' },
      { ...baseShot, id: 'cutaway', sourceKind: 'generated_video' },
      { ...baseShot, claimUses },
    ];
    const created = await callTool('flow_script_create', { ...storyboardExample, claims, shots });
    const cutawayDigest = created.nodeStates['shot:cutaway'].nodeDigest;
    const review = await callTool('flow_script_review', {
      scriptId: created.scriptId, expectedRevision: created.revision, nodeId: 'shot:cutaway', nodeDigest: cutawayDigest,
      reviewer: 'editor@example.com', decision: 'approve',
    });
    expect(review.story.claims).toEqual(claims);
    expect(created.provenance.itemsNeedingReview).toEqual([]);

    claims[0].statement = 'Group B has 13 responses.';
    claims[0].source.version = 'recount';
    const revised = await callTool('flow_script_update', {
      scriptId: created.scriptId, expectedRevision: review.story.revision, patch: { claims },
    });
    expect(revised.invalidations.affectedClaimItems).toEqual(claimUses.map(({ id }) => ({
      shotId: 'chart', id, changedClaimIds: ['group-b-count'],
    })));
    expect(revised.invalidations.invalidatedNodeIds).toEqual([]);
    expect(revised.nodeStates['shot:cutaway']).toMatchObject({ status: 'approved', nodeDigest: cutawayDigest });
    expect(revised.provenance.sourceList).toEqual([
      expect.stringContaining('Group B has 13 responses. — responses.csv, Group B, Responses column [recount]'),
    ]);

    const status = await callTool('flow_script_status', { scriptId: created.scriptId });
    expect(status.provenance.itemsNeedingReview).toMatchObject([
      { id: 'count-label', kind: 'label', needsReview: true, text: '12' },
      { id: 'takeaway', kind: 'narration', needsReview: true },
      {
        id: 'takeaway-cue', kind: 'caption', needsReview: true,
        claimIds: ['group-b-count'],
        plannedTimeline: { startSec: 18, endSec: 22 },
        sources: [{ source: { locator: 'Group B, Responses column', version: 'recount' } }],
      },
    ]);
    await expect(callTool('flow_script_update', {
      scriptId: created.scriptId, expectedRevision: revised.revision, patch: { claims: [] },
    })).rejects.toThrow(/shots\.2\.claimUses\.0\.claimIds/);

    claimUses[0].text = '13';
    claimUses[1].text = 'The second group has five more.';
    claimUses[2].text = claimUses[1].text;
    const corrected = await callTool('flow_script_update', {
      scriptId: created.scriptId, expectedRevision: revised.revision, patch: { shots, claims },
    });
    expect(corrected.provenance.itemsNeedingReview).toHaveLength(3);
    const approved = await callTool('flow_script_update', {
      scriptId: created.scriptId, expectedRevision: corrected.revision, patch: { shots, claims },
    });
    expect(approved.provenance.itemsNeedingReview).toHaveLength(0);
    expect(approved.nodeStates['shot:cutaway']).toMatchObject({ status: 'approved', nodeDigest: cutawayDigest });
  });

  const canonicalTwoShotPlan = {
    binding: { accountKey: 'filmmaker@example.com', projectId: 'story_project_01' },
    policy: { candidateLimit: 4, timeBudgetSec: 3600, creditCap: 0, policyRevision: 1 },
    governance: { privacyMode: 'private', referenceRights: 'synthetic', reviewAuthority: 'client_human' },
    brief: {
      title: 'The Alchemist Laboratory',
      aspectRatio: '16:9',
      fps: 24,
      targetDurationSec: 16,
    },
    bible: {
      characters: [
        { id: 'elena', name: 'Dr. Elena Vance', prompt: 'Cinematic portrait of Dr. Elena Vance' },
      ],
      locations: [
        { id: 'lab', name: 'Subterranean Lab', prompt: 'Dark underground laboratory with copper coils' },
      ],
      props: [
        { id: 'vial', name: 'Bioluminescent Vial', prompt: 'Glass vial containing swirling blue bioluminescent liquid' },
      ],
    },
    scenes: [
      { id: 'sc1', title: 'Lab Confrontation', locationId: 'lab' },
    ],
    shots: [
      {
        id: 'sh1',
        sceneId: 'sc1',
        plannedSourceFrames: 192,
        trim: { inFrame: 0, outFrame: 192 },
        entities: { characters: ['elena'], props: ['vial'] },
        prompt: 'Elena inspecting the bioluminescent vial on the lab table',
        expected_state_before: { props: { vial: { holder: null, state: 'inert' } } },
        expected_state_after: { props: { vial: { holder: 'elena', state: 'active' } } },
      },
      {
        id: 'sh2',
        sceneId: 'sc1',
        plannedSourceFrames: 192,
        trim: { inFrame: 0, outFrame: 192 },
        entities: { characters: ['elena'], props: ['vial'] },
        prompt: 'Elena lifting the glowing vial up to eye level, blue light illuminating her face',
        dependencies: [
          { type: 'continuity', target: 'shot:sh1' },
          { type: 'reference', target: 'char:elena' },
          { type: 'reference', target: 'prop:vial' },
        ],
        expected_state_before: { props: { vial: { holder: 'elena', state: 'active' } } },
        expected_state_after: { props: { vial: { holder: 'elena', state: 'active' } } },
      },
    ],
  };

  it('executes full vertical slice: create -> status -> review -> update -> invalidation via dispatcher', async () => {
    // 1. flow_story_create
    const created = await callTool('flow_story_create', canonicalTwoShotPlan);
    expect(created.storyId).toBeDefined();
    expect(created.revision).toBe(1);
    expect(created.canSpend).toBe(false);
    expect(created.liveVerified).toBe(false);

    const storyId = created.storyId;

    // 2. flow_story_status
    let status = await callTool('flow_story_status', { storyId });
    expect(status.title).toBe('The Alchemist Laboratory');
    expect(status.shotsSummary[0].readyForGeneration).toBe(false);
    expect(status.shotsSummary[0].blockingPrerequisites).toContain('char:elena');

    // 3. flow_story_review (approve lab, sc1, elena, vial)
    const labDigest = created.nodeStates['loc:lab'].nodeDigest;
    let rev = await callTool('flow_story_review', {
      storyId,
      expectedRevision: 1,
      nodeId: 'loc:lab',
      nodeDigest: labDigest,
      reviewer: 'filmmaker@example.com',
      decision: 'approve',
    });
    expect(rev.story.revision).toBe(2);

    rev = await callTool('flow_story_review', {
      storyId,
      expectedRevision: 2,
      nodeId: 'scene:sc1',
      nodeDigest: rev.story.nodeStates['scene:sc1'].nodeDigest,
      reviewer: 'filmmaker@example.com',
      decision: 'approve',
    });

    rev = await callTool('flow_story_review', {
      storyId,
      expectedRevision: 3,
      nodeId: 'char:elena',
      nodeDigest: rev.story.nodeStates['char:elena'].nodeDigest,
      reviewer: 'filmmaker@example.com',
      decision: 'approve',
    });

    rev = await callTool('flow_story_review', {
      storyId,
      expectedRevision: 4,
      nodeId: 'prop:vial',
      nodeDigest: rev.story.nodeStates['prop:vial'].nodeDigest,
      reviewer: 'filmmaker@example.com',
      decision: 'approve',
    });

    // 4. flow_story_status after entity approvals: sh1 is now ready for generation!
    status = await callTool('flow_story_status', { storyId });
    const shot1 = status.shotsSummary.find((s) => s.shotId === 'sh1');
    expect(shot1.readyForGeneration).toBe(true);

    const shot2 = status.shotsSummary.find((s) => s.shotId === 'sh2');
    expect(shot2.readyForGeneration).toBe(false);
    expect(shot2.blockingPrerequisites).toContain('shot:sh1');

    // 5. flow_story_update: mutate prop vial prompt (identity redesign)
    const updateRes = await callTool('flow_story_update', {
      storyId,
      expectedRevision: 5,
      patch: {
        bible: {
          ...canonicalTwoShotPlan.bible,
          props: [
            { id: 'vial', name: 'Bioluminescent Vial (Red)', prompt: 'Red glowing vial' },
          ],
        },
      },
    });

    expect(updateRes.revision).toBe(6);
    expect(updateRes.invalidations.invalidatedNodeIds).toContain('prop:vial');
    expect(updateRes.invalidations.affectedShots).toContain('sh1');
    expect(updateRes.invalidations.affectedShots).toContain('sh2');

    // 6. flow_story_status: sh1 is now stale and blocked again!
    status = await callTool('flow_story_status', { storyId });
    const shot1AfterUpdate = status.shotsSummary.find((s) => s.shotId === 'sh1');
    expect(shot1AfterUpdate.status).toBe('stale');
    expect(shot1AfterUpdate.readyForGeneration).toBe(false);
  });

  it('rejects stale expectedRevision on flow_story_update with STORAGE_CONFLICT', async () => {
    const created = await callTool('flow_story_create', canonicalTwoShotPlan);

    await expect(
      handleToolCall('flow_story_update', {
        storyId: created.storyId,
        expectedRevision: 99,
        patch: { brief: { title: 'New Title' } },
      })
    ).rejects.toThrow(/\[STORAGE_CONFLICT\]/);
  });

  it('rejects stale review submission with REVIEW_DIGEST_MISMATCH', async () => {
    const created = await callTool('flow_story_create', canonicalTwoShotPlan);

    await expect(
      handleToolCall('flow_story_review', {
        storyId: created.storyId,
        expectedRevision: 1,
        nodeId: 'char:elena',
        nodeDigest: 'stale_hash_that_does_not_match',
        reviewer: 'filmmaker@example.com',
        decision: 'approve',
      })
    ).rejects.toThrow(/\[REVIEW_DIGEST_MISMATCH\]/);
  });

  it('rejects status call with conflicting accountKey binding', async () => {
    const created = await callTool('flow_story_create', canonicalTwoShotPlan);

    await expect(
      handleToolCall('flow_story_status', {
        storyId: created.storyId,
        accountKey: 'intruder@example.com',
      })
    ).rejects.toThrow(/\[BINDING_CONFLICT\]/);
  });
});
