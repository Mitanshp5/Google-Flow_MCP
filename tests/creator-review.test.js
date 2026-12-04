import { describe, it, expect } from 'vitest';
import { handleToolCall } from '../src/index.js';
import { REVIEW_DIMENSIONS } from '../src/media/video-reviewer.js';

const dimensions = Object.fromEntries(REVIEW_DIMENSIONS.map(key => [key, 10]));
async function review(findings) {
  const result = await handleToolCall('flow_review_video', { dimensions, findings });
  return JSON.parse(result.content[0].text);
}

describe('editorial verdict and correction routing', () => {
  it('retains the visual score and flags the supplied caption discrepancy', async () => {
    const finding = { severity: 'CRITICAL', description: 'Caption says 80 when the approved chart says 8.' };
    const result = await review([finding]);
    expect(result).toMatchObject({
      verdict: 'needs_factual_correction', visualVerdict: 'excellent', overallScore: 10,
      corrections: [{ track: 'caption', observed: '80', expected: '8' }],
    });
    expect(result.fixGuide.detectedIssues).toEqual(['factual_error']);
    expect((await review([{ ...finding, status: 'verified_corrected' }])).corrections).toEqual([]);
  });

  it('keeps the review interval and expected correction for structured findings', async () => {
    const finding = { description: 'Incorrect scale', category: 'unit', track: 'narration',
      severity: 'HIGH', observed: 'kilometres', expected: 'metres', startSec: 2, endSec: 4 };
    expect((await review([finding])).corrections[0]).toMatchObject({ track: 'narration', expected: 'metres', startSec: 2, endSec: 4 });
    await expect(review([{ ...finding, endSec: 1 }])).rejects.toThrow(/interval/);
    expect((await review([{ severity: 'HIGH', description: 'Unwanted watermark in caption area' }])).fixGuide.detectedIssues).toContain('text_logo');
    expect((await review([{
      severity: 'CRITICAL',
      description: 'Caption text shows stale takeaway',
      track: 'caption',
      observed: 'four more',
      expected: 'five more',
    }])).corrections[0]).toMatchObject({ track: 'caption', observed: 'four more', expected: 'five more' });
  });
});
