import fs from 'node:fs';
import path from 'node:path';
import { verifyAccountState } from '../browser/app-state.js';
import { verifyDownloadedBytes } from '../assets/catalog.js';
import { acquireLock, atomicWriteJson, getRuntimeRoot, readVersionedJson } from '../storage/runtime-store.js';
import { FlowError } from '../utils/errors.js';
import { assertDirContained, assertFileContained, getScriptDir, getStory } from './store.js';

export function resolveTakeBinding({ scriptId, revisionId, shotId }, { root = getRuntimeRoot(), current = false } = {}) {
  if (!scriptId || !revisionId || !shotId) {
    throw new FlowError('INVALID_PARAMS', 'Take tracking requires scriptId, revisionId and shotId.');
  }
  const story = getStory(scriptId, { revisionId: current ? null : revisionId, root });
  if (story.revisionId !== revisionId) {
    throw new FlowError('STORAGE_CONFLICT', 'The story revision changed. Prepare the intended shot against its current revision.', { revisionId, currentRevisionId: story.revisionId });
  }
  const shot = story.shots.find(candidate => candidate.id === shotId);
  if (!shot) {
    throw new FlowError('INVALID_PARAMS', 'shotId does not exist in the specified story revision.', { scriptId, revisionId, shotId });
  }
  if (current && shot.sourceKind && shot.sourceKind !== 'generated_video') {
    throw new FlowError('INVALID_PARAMS', 'This shot uses a local or reused asset. Change its sourceKind to generated_video before preparing a take.', { shotId, sourceKind: shot.sourceKind });
  }
  const { accountKey, projectId } = story.binding;
  if (!/^[A-Za-z0-9_-]+$/.test(projectId) || verifyAccountState({ observed: accountKey }).state !== 'verified') {
    throw new FlowError('INVALID_PARAMS', 'Take tracking requires the story to bind an exact Flow project ID and Google account email.');
  }
  return { scriptId, revisionId, shotId, accountKey, projectId, projectUrl: `https://flow.google.com/project/${projectId}` };
}

export function assertTakeScope(binding, pageUrl, observedAccount) {
  const current = new URL(pageUrl);
  if (current.origin + current.pathname.replace(/\/$/, '') !== binding.projectUrl) {
    throw new FlowError('FLOW_PAGE_NOT_FOUND', 'Open the project bound to this shot before continuing.', { projectUrl: binding.projectUrl });
  }
  const account = verifyAccountState({ expected: binding.accountKey, observed: observedAccount });
  if (account.state !== 'verified') {
    throw new FlowError(account.state === 'mismatch' ? 'ACCOUNT_MISMATCH' : 'ACCOUNT_UNVERIFIED',
      'Verify the story’s Google account in Flow before continuing.', { expectedAccount: binding.accountKey });
  }
}

export function getTakeDir(binding, jobId, root = getRuntimeRoot()) {
  if (typeof jobId !== 'string' || !/^[a-f0-9]{8}$/.test(jobId)) {
    throw new FlowError('INVALID_PARAMS', 'jobId must be the eight-character video preparation job ID.');
  }
  const dir = path.resolve(getScriptDir(binding.scriptId, root), 'takes', jobId);
  assertDirContained(dir, root, binding.scriptId);
  return dir;
}

function readRecord(file, binding, jobId, root) {
  assertFileContained(file, root, binding.scriptId);
  if (!fs.existsSync(file)) return null;
  const record = readVersionedJson(file);
  if (record.jobId !== jobId || record.scriptId !== binding.scriptId) {
    throw new FlowError('STORAGE_CORRUPT', 'The take record does not match its story or preparation job.');
  }
  return record;
}

function matches(binding, record) {
  return ['revisionId', 'shotId', 'accountKey', 'projectId'].every(key => record[key] === binding[key]);
}

export function getTakeRecord(binding, jobId, { root = getRuntimeRoot() } = {}) {
  const file = path.join(getTakeDir(binding, jobId, root), 'manifest.json');
  const record = readRecord(file, binding, jobId, root);
  return record && matches(binding, record) ? record : null;
}

function writeRecord(binding, jobId, root, update) {
  const file = path.join(getTakeDir(binding, jobId, root), 'manifest.json');
  const lockFile = `${file}.lock`;
  assertFileContained(lockFile, root, binding.scriptId);
  const lock = acquireLock(lockFile);
  try {
    const current = readRecord(file, binding, jobId, root);
    const next = update(current);
    if (next !== current) atomicWriteJson(file, next);
    return next;
  } finally {
    lock.release();
  }
}

export function saveTakePreparation(binding, { jobId, quantity }, { root = getRuntimeRoot() } = {}) {
  return writeRecord(binding, jobId, root, current => {
    if (current) throw new FlowError('STORAGE_CONFLICT', 'A take record already exists for this preparation job.');
    return { v: 1, ...binding, jobId, quantity, confirmation: null, approved: null };
  });
}

export function recordTakeConfirmation(binding, jobId, confirmation, { root = getRuntimeRoot() } = {}) {
  return writeRecord(binding, jobId, root, current => {
    if (!current || !matches(binding, current)) {
      throw new FlowError('STORAGE_CONFLICT', 'The take does not match its recorded preparation.');
    }
    if (current.confirmation && (confirmation.status === 'invocation_pending' || current.confirmation.jobId !== confirmation.jobId)) {
      throw new FlowError('STORAGE_CONFLICT', 'This preparation has a recorded confirmation attempt. Inspect its existing output.');
    }
    if (confirmation.status === 'not_invoked') {
      if (current.confirmation?.status !== 'invocation_pending') {
        throw new FlowError('STORAGE_CONFLICT', 'Only a pending confirmation attempt can be cleared before invocation.');
      }
      return { ...current, confirmation: null };
    }
    return { ...current, confirmation };
  });
}

export function saveApprovedTake(binding, jobId, { asset, media, expectedApproval = null, evidence }, { root = getRuntimeRoot() } = {}) {
  return writeRecord(binding, jobId, root, current => {
    if (!current?.confirmation || !matches(binding, current)) {
      throw new FlowError('STORAGE_CONFLICT', 'The take does not match a recorded confirmation attempt.');
    }
    if ((current.approved?.media.path ?? null) !== expectedApproval) {
      throw new FlowError('STORAGE_CONFLICT', 'Another request changed the approved take. Retrieve the recorded approval.');
    }
    if (current.approved && current.approved.media.hash !== media.hash) {
      throw new FlowError('STORAGE_CONFLICT', 'Replacement bytes do not match the approved take.');
    }
    const approved = current.approved
      ? { ...current.approved, media }
      : { asset, evidence, media, approvedAt: new Date().toISOString() };
    const next = { ...current, approved };
    if (verifyApprovedTake(next, { root }).status !== 'verified') {
      throw new FlowError('STORAGE_CONFLICT', 'Downloaded media failed verification before the approval could be saved.');
    }
    return next;
  });
}

export function verifyApprovedTake(record, { root = getRuntimeRoot() } = {}) {
  const { path: file, hash, size } = record.approved.media;
  const archive = getTakeDir(record, record.jobId, root);
  assertFileContained(file, archive, record.scriptId);
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size !== size) return { status: 'media_changed' };
    const check = verifyDownloadedBytes({ bytes: fs.readFileSync(file), expectedKind: 'video' });
    return { status: check.ok && check.hash === hash ? 'verified' : 'media_changed' };
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'media_missing' };
    return { status: 'media_unreadable' };
  }
}
