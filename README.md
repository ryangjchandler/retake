# Retake

A local video editor for putting screen recordings together. Line up your takes, cut out the mistakes, add fades, and export one file without losing quality.

![Retake with a clip selected on the timeline](docs/screenshot.png)

To set it up, see [INSTALL.md](INSTALL.md).

## What it does

- **Edit takes into one video.** Add a folder of recordings and they go on the timeline in file-name order. Scrub frame by frame, split, trim, reorder, and undo anything.
- **Fade in and out.** Hover a clip and drag the white dots at its top corners, or type exact lengths in the right-hand panel.
- **Crop every clip at once**, for example to hide the macOS menu bar.
- **Clean up your voice.** Turn down rumble, plosive pops, and breaths in the export. **Preview 5 s** lets you hear the result first.
- **Save presets** of your crop, fades, voice cleanup, and export settings, and apply them to any project in one step.
- **Export without losing quality**, as lossless H.264 (MOV or MP4) or ProRes 422 HQ.
- **Upload to Bunny Stream** in the background when an export finishes, so you can keep editing.

## Shortcuts

| Key | Action |
| --- | --- |
| Space | Play / pause |
| ← → | One frame back / forward (Shift: one second) |
| ↑ ↓ | Previous / next cut |
| S | Split at the playhead |
| Q / W | Cut the clip's start / end at the playhead |
| Delete | Delete the selected clip |
| ⌘Z / ⇧⌘Z | Undo / redo |
| + / − | Zoom the timeline (⌘ and scroll also zoom) |
| ? | Show all shortcuts |

## Quality

Exports always read your original files, which Retake never changes. With lossless H.264, every frame outside a fade is identical to the source, and a cropped export is lossless too. Files come out larger than your recordings because nothing is compressed away; your video host compresses the upload. Audio is uncompressed 24-bit PCM in MOV, or lossless ALAC in MP4.

Record every take at the same resolution and frame rate. Clips that differ from the export settings get scaled or converted, which isn't lossless.
