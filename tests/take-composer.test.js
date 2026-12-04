import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readTakeComposerDigest } from '../src/browser/take-composer.js';
import { readAuthoritativeSettings } from '../src/browser/safe-actions.js';
import { readComposerSnapshot } from '../src/browser/composer-state.js';

vi.mock('../src/browser/safe-actions.js', () => ({ readAuthoritativeSettings: vi.fn() }));
vi.mock('../src/browser/composer-state.js', () => ({ readComposerSnapshot: vi.fn() }));

describe('tracked take pre-click composer comparison', () => {
  const expected = { mode: 'video', model: 'Omni Flash', quantity: 1, ratio: '9:16', duration: '8s', quality: '720p' };
  const editor = { count: async () => 1, inputValue: vi.fn() };
  const page = { locator: () => ({ locator: () => editor }) };
  const refs = { chipsObservable: true, slotsObservable: true, uploadsObservable: true, pendingUploads: [], chips: [], slots: {}, settings: { agentMode: 'false', referenceMode: 'frames' } };
  beforeEach(() => {
    readAuthoritativeSettings.mockResolvedValue(expected);
    readComposerSnapshot.mockResolvedValue(refs);
    editor.inputValue.mockResolvedValue('Show the chart.');
  });

  it('detects a different prompt, model, quantity, or conditioning frame', async () => {
    const initial = await readTakeComposerDigest(page, expected);
    expect(initial).toMatch(/^[a-f0-9]{64}$/);
    editor.inputValue.mockResolvedValueOnce('Show a different chart.');
    expect(await readTakeComposerDigest(page, expected)).not.toBe(initial);
    for (const change of [{ quantity: 2 }, { model: 'New model' }]) {
      readAuthoritativeSettings.mockResolvedValueOnce({ ...expected, ...change });
      expect(await readTakeComposerDigest(page, expected)).toBeNull();
    }
    readComposerSnapshot.mockResolvedValueOnce({ ...refs, slots: { start: { assetId: 'replacement', crop: null } } });
    expect(await readTakeComposerDigest(page, expected)).not.toBe(initial);
  });

  it('requires a unique visible editor and settled references', async () => {
    expect(await readTakeComposerDigest({ locator: () => ({ locator: () => ({ count: async () => 2 }) }) })).toBeNull();
    readComposerSnapshot.mockResolvedValueOnce({ ...refs, pendingUploads: ['loading'] });
    expect(await readTakeComposerDigest(page, expected)).toBeNull();
  });
});
