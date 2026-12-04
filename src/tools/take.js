import path from 'node:path';
import { getPage } from '../browser/connect.js';
import { assertDirContained } from '../script/store.js';
import { getTakeDir, getTakeRecord, resolveTakeBinding, saveApprovedTake, verifyApprovedTake } from '../script/take-store.js';
import { handleDownloadWithPage } from './download-latest.js';

export async function handleTake(input, { getPageFn = getPage, root } = {}) {
  const { action, jobId, assetId } = input;
  const binding = resolveTakeBinding(input, { root });
  const key = { scriptId: binding.scriptId, revisionId: binding.revisionId, shotId: binding.shotId, jobId };
  const record = getTakeRecord(binding, jobId, { root });
  if (!record) {
    return { ...key, status: 'not_found', reason: 'preparation_evidence_missing',
      nextAction: 'Use the scriptId, revisionId, shotId and jobId returned by a tracked flow_generate_video preparation.' };
  }

  const approved = record.approved;
  const verification = approved ? verifyApprovedTake(record, { root }).status : null;
  const approvalDetails = approved ? { asset: approved.asset, evidence: approved.evidence, approvedAt: approved.approvedAt,
    hash: approved.media.hash, size: approved.media.size, mime: approved.media.mime } : null;
  const retained = () => ({ ...key, status: 'verified', ...approvalDetails, path: approved.media.path });
  if (action === 'get') {
    if (!approved) return { ...key, status: 'not_approved', nextAction: 'List the job’s candidates with flow_take and approve the intended assetId.' };
    if (verification === 'verified') return retained();
    return { ...key, status: verification, ...approvalDetails, expectedPath: approved.media.path,
      nextAction: approved.asset.remoteMediaId
        ? 'Make the approved asset visible in the bound project and call flow_take approve with its exact assetId to recover the matching bytes.'
        : 'Restore the saved file from backup, or list candidates and explicitly approve the same take again. Recovery requires the stored SHA-256 hash to match.' };
  }
  if (!record.confirmation) {
    return { ...key, status: 'preparation_only', nextAction: 'Confirm this prepared video job with flow_generate_confirm when you are ready to submit.' };
  }
  if (action === 'approve' && approved) {
    if (assetId === approved.asset.assetId && verification === 'verified') return retained();
    if (assetId !== approved.asset.assetId && (verification === 'verified' || approved.asset.remoteMediaId)) {
      return { ...key, status: 'already_approved', ...approvalDetails,
        nextAction: 'Use flow_take get to retrieve the recorded choice, or approve its exact assetId to recover missing media.' };
    }
  }

  const mediaIds = new Set(record.confirmation.mediaIds);
  const filterAssets = (tiles) => {
    if (approved?.asset.remoteMediaId) return tiles.filter(tile => tile.assetId === approved.asset.assetId);
    const matching = tiles.filter(tile => mediaIds.has(tile.assetId));
    if (matching.length >= record.quantity) return matching;
    if (mediaIds.size >= record.quantity) return tiles.filter(tile => mediaIds.has(tile.assetId) || tile.identityKind === 'thumbnail-url');
    return tiles;
  };
  const options = { expectedAccount: binding.accountKey, filterAssets };
  const page = getPageFn();
  const candidateEvidence = id => mediaIds.has(id) ? 'submission_media_id' : 'creator_selection_required';
  if (action === 'candidates') {
    const result = await handleDownloadWithPage(page, { project_url: binding.projectUrl }, { ...options, discoverOnly: true });
    if (result.status !== 'candidates') return { ...key, ...result };
    return { ...key, status: 'candidates', confirmationStatus: record.confirmation.status,
      observedMediaIds: [...mediaIds], assets: result.assets.map(asset => ({ ...asset, evidence: candidateEvidence(asset.assetId) })),
      nextAction: result.assets.length
        ? 'Review the labelled videos in Flow, then call flow_take approve with the exact assetId for the intended take.'
        : 'Make the completed variants visible in the bound Flow project, then list candidates again.' };
  }

  const archive = getTakeDir(binding, jobId, root);
  let result;
  try {
    result = await handleDownloadWithPage(page, { project_url: binding.projectUrl, asset_id: assetId }, {
      ...options,
      expectedHash: approved?.media.hash,
      getOutputDirFn: kind => {
        const dir = path.join(archive, kind);
        assertDirContained(dir, archive, binding.scriptId);
        return dir;
      },
    });
  } catch (error) {
    if (error.code !== 'MEDIA_HASH_MISMATCH') throw error;
    return { ...key, status: 'media_changed', ...approvalDetails,
      nextAction: 'The available file has different bytes. Locate the original asset or restore the recorded file from backup.' };
  }
  if (result.status !== 'downloaded') {
    return { ...key, ...result, nextAction: 'Make the intended video visible and refresh flow_take candidates before approving its current assetId.' };
  }
  const { asset: observed, path: file, verification: { hash, size, mime } } = result;
  const asset = { assetId, title: observed.title, identityKind: observed.identityKind,
    remoteMediaId: observed.identityKind === 'media-id' ? assetId : null };
  const saved = saveApprovedTake(binding, jobId, { asset, media: { path: file, hash, size, mime },
    evidence: mediaIds.has(assetId) ? 'submission_media_id' : 'creator_selected', expectedApproval: approved?.media.path }, { root });
  return { ...key, status: 'verified', asset: saved.approved.asset, evidence: saved.approved.evidence,
    approvedAt: saved.approved.approvedAt, path: file, hash, size, mime };
}
