# Shot Plan

For a revisioned story, start with the `flow_script_create` example in [tool-calls.json](tool-calls.json). Submit its `arguments` object. The example creates one 192-frame chart card and reports 8 usable seconds at 24 fps. Use the approved account and project binding for production.

## Campaign decisions

- Approved brief:
- Narrative arc and final target duration:
- Exact Flow account/project and observed model capabilities:
- Primary style and optional secondary beat:
- Total authorized credit exposure and remaining budget:
- Edit framing/audio/post-production decisions:

## Repeat for each shot

- Shot ID and story order:
- Beat and purpose:
- Source kind (`generated_video`, `supplied_still`, `reused_clip`, or `local_graphic`):
- Subject, product, setting, opening pose, and ending pose:
- One clear visible action:
- Spoken line / on-screen copy / sound request:
- Claim IDs and the exact label, narration, caption, or visual that uses them:
- Prompt:
- Camera field:
- Style field:
- Exact model, ratio, duration, quality, and quantity:
- Conditioning mode: Frames OR Ingredients:
- Required reference files/names and exact slot roles:
- Continuity entering/leaving the shot:
- Planned source duration, trim in/out, usable duration, transition handles:
- Capability/read-back evidence; missing/unsupported settings:
- Expected quote, quote evidence, approved ceiling, retry exposure:
- Creative approval:
- Preparation job ID and verified state:
- Submission authorization and result; unknown exposure:
- Remote completion observation and selected asset identity:
- Verified download path and visual/audio review:

## Budget and claim review

Set `sourceKind` on each shot. Only `generated_video` contributes generation credits. For generated shots, set `quantity` to the desired number of takes. Check `budget.perShotEstimate` for the assumed quantity and rate source. If a rate is unknown, budget from a preparation quote or a creator's estimate with the per-take `estimatedCredits` field. Confirmation still checks a live quote and the credit ceiling.

Record factual labels, narration, captions, and visual claims as `shots[].claimUses` entries. Give each entry a stable `id` within the shot, a `kind` of `label`, `narration`, `caption`, or `visual`, its exact `text`, and the supporting `claimIds`. Use `startFrame` and exclusive `endFrame` to specify a range relative to the trimmed shot. The full trimmed shot is the default. Pass the same claim IDs to the assembly manifest for the corresponding cues and artwork.

When a claim changes, `flow_script_update` flags each linked item in `invalidations.affectedClaimItems`. `flow_script_status` shows `provenance.itemsNeedingReview` with sources and planned timing. Verify the final time ranges against the assembly report after accounting for overlaps and edit changes. Once the source and each corrected item have been checked, set their `reviewState` to `approved` in a subsequent update. Use `provenance.sourceList` for the delivery source list.

## Edit check

Calculate total usable durations and any overlaps/inserts with a tool. Confirm handles fit within real source durations. Distinguish render duration from final usable duration. Any unsupported timing, reference mode, or delivery ratio requires an approved plan change; do not silently coerce it.
