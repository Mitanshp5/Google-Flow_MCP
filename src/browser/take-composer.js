import { readAuthoritativeSettings } from './safe-actions.js';
import { readComposerSnapshot } from './composer-state.js';
import { normalizePromptText, readEditorText } from '../utils/prompt.js';
import { digestRequest } from '../domain/contracts.js';

// Bind the confirmed take to the visible editor, including changes made in
// Chrome between calls. Timestamps, gallery titles and other mutable UI
// decoration do not identify the content of a generation.
export async function readTakeComposerDigest(page, expected = {}) {
  const settings = await readAuthoritativeSettings(page);
  if (settings.mode !== 'video' || !settings.model || !settings.quantity || !settings.duration || !settings.ratio) return null;
  for (const field of ['model', 'ratio', 'quality', 'duration', 'quantity']) {
    if (expected[field] != null && settings[field] !== expected[field]) return null;
  }
  const editor = page.locator('flow-base-prompt-box:visible, #composer:visible').locator(
    'textarea:visible, [contenteditable="true"]:visible'
  );
  if (await editor.count() !== 1) return null;
  const prompt = normalizePromptText(await readEditorText(editor));
  if (!prompt) return null;
  const refs = await readComposerSnapshot(page, editor);
  if (!refs.chipsObservable || !refs.slotsObservable || !refs.uploadsObservable || refs.pendingUploads.length) return null;
  if ([...refs.chips, ...Object.values(refs.slots)].some(ref => !ref.assetId)) return null;
  const identity = ref => ({ assetId: ref.assetId, crop: ref.crop ?? null });
  return digestRequest({
    prompt, settings, mode: refs.settings.referenceMode ?? null, agentMode: refs.settings.agentMode ?? null,
    chips: refs.chips.map(identity),
    slots: Object.fromEntries(Object.entries(refs.slots).map(([key, ref]) => [key, identity(ref)])),
  });
}
