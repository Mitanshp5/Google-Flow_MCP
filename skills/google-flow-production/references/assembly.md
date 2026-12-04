# Assembly and Delivery

## Assembly is local-only

There is no MCP editor or exporter tool. Assembly of reviewed clips is a local, separately authorized operation. Use a local edit only when it is explicitly approved; otherwise return the verified source clips with an honest assembly limitation. This skill does not add an arbitrary-length exporter or automatically run FFmpeg.

## Scripted Media Assembly Helper

A cross-platform helper is provided at `scripts/assemble-video.mjs` to automate FFprobe clip probing, robust last-frame extraction with frame-index fallback, continuity-safe concat/transitions, and optional narration/music audio mixing:

```bash
# Example invocation (supports JSON clip descriptors with chainType/verifiedContinuity)
node scripts/assemble-video.mjs --inputs clip1.mp4 clip2.mp4 clip3.mp4 --output final_cut.mp4 --transition auto --extract-frames --report assembly_report.json
```

The script verifies:
1. Every input has a valid decodable video stream via FFprobe.
2. Extracts continuation frames into a named directory with size and format verification.
3. Enforces continuity safety: when `--skip-lead` is used on standalone/root shots, any shot marked `chainType: "CONTINUATION"` has lead-trimming automatically suppressed (`suppressedLeadTrims`) so frame-chained transitions stay intact.
4. Selects cuts safely under `--transition auto`: hard cuts within verified continuous `CONTINUATION` segments, and configurable `xfade`/`acrossfade` (`fade`, `wipeleft`, `dissolve`) between independent segments.
5. Normalizes to H.264 `yuv420p` video at the planned frame rate and 48 kHz stereo AAC audio, with optional narration ducking and music underlay.
6. Confirms the exact planned picture frame count after trims and overlaps. Compares the actual AAC stream duration with the final picture timeline using a tolerance of one AAC frame.
7. With `--report`, records clip timing, suppressed lead trims, narration treatment, measured muxed audio duration, output properties, and any authored layers resolved to the edit.

### Narration that runs past the picture

The helper measures the selected audio stream before encoding. If narration extends past the picture, it reports both end times and the overrun and exits with an error. Adjust the cut and rerun, or select one of the treatments below with `--narration-overrun` or the manifest's `narrationOverrun` field.

- `extend-still` holds the final picture and its visible artwork to the first frame boundary that covers the complete narration. Caption cues retain their authored timing.
- `trim` cuts narration at the picture end. The report records the duration removed.

A shorter narration plays to its natural end. The report records the remaining picture time after the narration. Existing source or music audio can continue over that interval. For silent sources, the mixer keeps the silence through the end.

### Editable captions and approved artwork

Create an edit manifest alongside your local media. This example places the supplied chart in the upper frame and the captions near the bottom of a vertical preview.

```json
{
  "clips": [
    { "id": "intro", "path": "intro.mp4", "durationSec": 7 },
    { "id": "compare", "path": "compare.mp4" }
  ],
  "width": 1080,
  "height": 1920,
  "fps": 24,
  "transition": "xfade",
  "xfadeDuration": 0.5,
  "captions": {
    "position": { "x": 0.5, "y": 0.87 },
    "preview": true,
    "cues": [
      {
        "id": "comparison-caption",
        "clipId": "compare",
        "startSec": 1,
        "endSec": 4,
        "text": "The second group has four more.",
        "claimIds": ["group-comparison"]
      }
    ]
  },
  "overlays": [
    {
      "id": "labelled-chart",
      "clipId": "compare",
      "startSec": 0.5,
      "endSec": 5,
      "path": "approved-chart.png",
      "x": 80,
      "y": 260,
      "width": 920,
      "height": 1000,
      "claimIds": ["group-comparison"]
    }
  ]
}
```

```bash
node scripts/assemble-video.mjs --manifest cut.json --output final.mp4 --report report.json
```

- `startSec` is inclusive and `endSec` is exclusive. With `clipId`, use times measured from the original source clip. Trims and crossfade overlap move the cues with the clip. Without `clipId`, use times on the final edit. The report includes the start and end frames and lists items trimmed out of the edit.
- Use PNG, JPEG, or WebP stills for approved charts and labels. Position each by its top-left pixel `x` and `y`. Supply both `width` and `height` for a box that fits the artwork proportionally. Artwork goes into the delivery video and the preview.
- Caption `position` uses fractions of the output frame for the center of the cue. Override it on an individual cue to avoid axes, units, labels, or credits. Use line breaks for long captions. The preview uses a local font through FFmpeg's `drawtext` filter. Supply `captions.fontPath` for a specific font or character set.
- The example writes `final.mp4`, `final.vtt` and `final.caption-preview.mp4`. Set `captions.path` to name the WebVTT, and set `captions.preview` to an MP4 path to name the burn-in preview. The CLI also accepts `--captions-output` and `--caption-preview`. Edit `captions.cues` in the manifest to regenerate both outputs from one correction. The main MP4 pairs with the editable WebVTT. The subtitle file carries any cue and claim IDs in WebVTT notes, which are hidden during playback.
- Relative paths in the manifest resolve beside the manifest. Clip paths also support legacy paths relative to the current directory if the file is absent beside the manifest. Paths passed as CLI options resolve from the current directory.

## Plan a local edit

1. Preserve each original verified download. Work on separate named copies in an approved output directory.
2. Confirm `ffmpeg` and `ffprobe` are available using the terminal tool. Do not install dependencies without authorization. Invoke executable argument arrays, not user-interpolated shell strings.
3. Probe every real input with FFprobe JSON output. Check that it is the intended video and record width, height, duration, codecs, frame rate, audio presence, and audio format. Reject missing/corrupt inputs. Validate requested trim ranges against actual duration.
4. Write an ordered edit plan that names each clip, trim range, intended output framing, and optional B-roll position. B-roll should replace a planned interval when the final duration must stay fixed; simply inserting it lengthens the edit. Obtain approval for crop/pad choices, silent gaps, extra generation, music, captions, or voiceover if not already in scope.
5. Stream-copy concatenation is appropriate only for matching stream layouts, codecs/parameters, resolution, time base, and audio configuration. Otherwise explicitly normalize scale/padding, sample aspect ratio, frame rate/time base, pixel format, and audio rate/channels into intermediate clips before concatenation. Selecting a different output codec alone does not normalize arbitrary inputs. Use controlled staging filenames and validate/escape any concat list; do not paste untrusted paths into shell commands.
6. For silent inputs, retain silence deliberately or add an approved audio source; do not claim a voiceover exists. Check rights for music and other supplied media. Save to a new output path and do not overwrite originals.

## Verify the final artifact

Probe the actual output and compare measured duration, dimensions, codecs, frame rate, and audio status with the approved delivery specification. A successful FFmpeg exit is not sufficient. Play it back to inspect every cut, face/product continuity, framing, readable text, pacing, dialogue, audible joins, and any music or captions. If playback review cannot be performed, say it remains unverified.

Deliver the actual final file path, actual measured duration and dimensions, and a short statement of remaining limitations. Do not call the result finished when only a plan, local queue completion, unreviewed source files, or a command template exists. Record source-to-output mapping and review results in the asset manifest.
