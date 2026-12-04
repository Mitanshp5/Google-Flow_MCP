import { canonicalStringify } from '../domain/contracts.js';
import { FlowError } from '../utils/errors.js';

export const CLAIM_REVIEW_STATES = Object.freeze(['pending', 'approved', 'needs_review']);
export const CLAIM_USE_KINDS = Object.freeze(['label', 'narration', 'caption', 'visual']);

function invalidClaim(field, expectation) {
  throw new FlowError('INVALID_STORY_SCHEMA', `[INVALID_STORY_SCHEMA] ${field} ${expectation}`, { field });
}

function requireClaimText(value, field) {
  if (typeof value !== 'string' || !value.trim()) invalidClaim(field, 'must be a non-empty string');
  return value;
}

function reviewState(value = 'pending', field) {
  if (!CLAIM_REVIEW_STATES.includes(value)) invalidClaim(field, `must be one of ${CLAIM_REVIEW_STATES.join(', ')}`);
  return value;
}

export function validateClaims(claims) {
  if (claims === undefined) return undefined;
  if (!Array.isArray(claims)) invalidClaim('claims', 'must be an array');

  const ids = new Set();
  return claims.map((claim, index) => {
    const field = `claims.${index}`;
    const id = requireClaimText(claim?.id, `${field}.id`);
    if (ids.has(id)) invalidClaim(`${field}.id`, `duplicates claim '${id}'`);
    ids.add(id);
    return {
      id,
      statement: requireClaimText(claim.statement, `${field}.statement`),
      source: {
        reference: requireClaimText(claim.source?.reference, `${field}.source.reference`),
        locator: requireClaimText(claim.source?.locator, `${field}.source.locator`),
        ...(claim.source?.version !== undefined
          ? { version: requireClaimText(claim.source.version, `${field}.source.version`) }
          : {}),
      },
      reviewState: reviewState(claim.reviewState, `${field}.reviewState`),
    };
  });
}

export function validateClaimUses(shot, claimsById, field) {
  if (shot.claimUses === undefined) return;
  if (!Array.isArray(shot.claimUses)) invalidClaim(field, 'must be an array');
  const ids = new Set();
  shot.claimUses = shot.claimUses.map((use, index) => {
    const item = `${field}.${index}`;
    const id = requireClaimText(use?.id, `${item}.id`);
    if (ids.has(id)) invalidClaim(`${item}.id`, `duplicates use '${id}' on shot '${shot.id}'`);
    ids.add(id);
    if (!CLAIM_USE_KINDS.includes(use.kind)) invalidClaim(`${item}.kind`, `must be one of ${CLAIM_USE_KINDS.join(', ')}`);
    if (!Array.isArray(use.claimIds) || use.claimIds.length === 0) {
      invalidClaim(`${item}.claimIds`, 'must contain at least one registered claim ID');
    }
    const claimIds = [...new Set(use.claimIds)];
    for (const claimId of claimIds) {
      if (!claimsById.has(claimId)) invalidClaim(`${item}.claimIds`, `references unknown claim '${String(claimId)}'`);
    }
    const { startFrame = 0, endFrame = shot.usableFrames } = use;
    if (!Number.isSafeInteger(startFrame) || startFrame < 0
      || !Number.isSafeInteger(endFrame) || endFrame <= startFrame || endFrame > shot.usableFrames) {
      invalidClaim(item, `must use a positive frame range within the shot's ${shot.usableFrames} usable frames`);
    }
    return {
      id,
      kind: use.kind,
      text: requireClaimText(use.text, `${item}.text`),
      claimIds,
      // Omitted endpoints follow the shot's trim in later revisions.
      ...(use.startFrame !== undefined ? { startFrame } : {}),
      ...(use.endFrame !== undefined ? { endFrame } : {}),
      reviewState: reviewState(use.reviewState, `${item}.reviewState`),
    };
  });
  shot.claimIds = [...new Set(shot.claimUses.flatMap((use) => use.claimIds))];
}

function withoutReviewState({ reviewState: _reviewState, ...content }) {
  return canonicalStringify(content);
}

export function reconcileClaimReviews(previous, updated) {
  const previousClaims = new Map((previous.claims || []).map((claim) => [claim.id, claim]));
  const changedClaims = new Set();
  for (const claim of updated.claims || []) {
    const old = previousClaims.get(claim.id);
    if (old && withoutReviewState(old) !== withoutReviewState(claim)) {
      claim.reviewState = 'needs_review';
      changedClaims.add(claim.id);
    } else if (old?.reviewState === 'approved' && claim.reviewState !== 'approved') {
      changedClaims.add(claim.id);
    }
  }

  const previousShots = new Map((previous.shots || []).map((shot) => [shot.id, shot]));
  const affectedItems = [];
  for (const shot of updated.shots) {
    const oldUses = new Map((previousShots.get(shot.id)?.claimUses || []).map((use) => [use.id, use]));
    for (const use of shot.claimUses || []) {
      const changes = use.claimIds.filter((id) => changedClaims.has(id));
      const old = oldUses.get(use.id);
      if (changes.length || (old && withoutReviewState(old) !== withoutReviewState(use))) {
        use.reviewState = 'needs_review';
        affectedItems.push({ shotId: shot.id, id: use.id, changedClaimIds: changes });
      }
    }
  }
  return affectedItems;
}

// Editorial attachments have their own review state. A change to generated
// content is represented by the shot's normal creative inputs (e.g. prompt).
export function withoutShotClaims(shot) {
  if (!shot.claimUses) return shot;
  const { claimUses: _claimUses, claimIds: _claimIds, ...content } = shot;
  return content;
}

export function summarizeClaimProvenance(story) {
  if (!story.claims?.length && !story.shots.some((shot) => shot.claimUses?.length)) return undefined;
  const claims = story.claims || [];
  const byId = new Map(claims.map((claim) => [claim.id, claim]));
  const items = [];
  const { num, den } = story.timeline.fps;
  let offsetFrames = 0;
  for (const shot of story.shots) {
    for (const use of shot.claimUses || []) {
      const startFrame = offsetFrames + (use.startFrame ?? 0);
      const endFrame = offsetFrames + (use.endFrame ?? shot.usableFrames);
      const sources = use.claimIds.map((id) => byId.get(id));
      const needsReview = use.reviewState !== 'approved' || sources.some((claim) => claim.reviewState !== 'approved');
      items.push({
        ...use,
        shotId: shot.id,
        needsReview,
        plannedTimeline: {
          startFrame,
          endFrame,
          startSec: startFrame * den / num,
          endSec: endFrame * den / num,
        },
        sources,
      });
    }
    offsetFrames += shot.usableFrames;
  }
  return {
    claims,
    items,
    itemsNeedingReview: items.filter((item) => item.needsReview),
    sourceList: claims.map(({ id, statement, source, reviewState }) =>
      `[${id}] ${statement} — ${source.reference}, ${source.locator}${source.version ? ` [${source.version}]` : ''} (${reviewState})`),
  };
}
