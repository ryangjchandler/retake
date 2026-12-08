# Video editor

A small local editor for putting episode recordings together: line up clips, cut out mistakes, add fades, and export one file without throwing away quality.

## Running it

You need Node 20 or newer and ffmpeg (`brew install ffmpeg`).

From the repository root:

```sh
npm run editor
```

Then open http://127.0.0.1:4777. Use `npm run editor -- --port 5000` to change the port. Set `FFMPEG_PATH` and `FFPROBE_PATH` if ffmpeg is not on your `PATH`.

## Editing

Click **Add…** and pick clips, or use **Add whole folder** to bring in a folder of takes in file-name order and put them on the timeline.

- Click or drag on the timeline to scrub; the preview shows the exact frame.
- Drag a clip's edge to trim it, and drag a clip to reorder it. Everything after it moves up, so there are no gaps.
- Drag the white dots at the top corners of a clip to set its fade in and fade out, or type exact lengths in the panel on the right. **Apply these fades to every clip** copies them to the whole timeline.
- Drag clips in from the bin, or double-click one to append it.
- **Crop all clips** in the right-hand panel trims pixels off every clip, for example the macOS menu bar from the top. Clicking into the fields shows the whole frame with the cropped area dimmed.
- **Presets** in the top bar save the crop, the fades from **Apply these fades to every clip**, and the export format and file type, so you can apply them to any project in one step. They are stored in `video-editor/presets/`.
- **Rename** next to **New** renames the current project.
- **Voice cleanup** in the right-hand panel turns down rumble (low cut), the low-frequency thump of "p" and "b" sounds (plosives), and breaths between phrases. It applies to exports only; **Preview 5 s** plays five seconds from the playhead with it applied. Thresholds follow each recording's measured speech level, so the same setting suits quiet and loud takes. Breaths are turned down rather than cut to silence. Presets save these settings too.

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

Projects save on their own to `video-editor/projects/` and keep paths to your original files, which are never changed. Thumbnails, waveforms, and preview copies are cached in `video-editor/.cache/`, which you can delete at any time.

## Uploading to Bunny Stream

Tick **Upload to Bunny Stream when the export finishes** in the Export dialog. The first time, **Set up…** asks for the library ID and the library's API key (Bunny dashboard: Stream, your library, API). The key is checked when you save it and stays in `video-editor/settings.json`, which git ignores. Setting `BUNNY_STREAM_API_KEY` and `BUNNY_LIBRARY_ID` in the environment works too.

The upload runs in the editor's server, so you can close the dialog, switch projects, or reload the page while it goes. The top bar shows its progress, then Bunny's encoding progress, and a message when the video is ready. Uploads resume from the last chunk after a dropped connection. Cancelling an upload removes the unfinished video from Bunny. Stopping the editor stops any upload in progress.

## Quality

Exports always read your original files, never the previews.

- **Lossless H.264** keeps every frame bit-for-bit identical to the source, except frames inside a fade, which have to be redrawn. YouTube, Vimeo, and Bunny accept it. Files are larger than the originals because nothing is compressed away.
- **ProRes 422 HQ** is the usual editing format. Choose it if you will edit the export again in another app.

Cropping copies the kept pixels unchanged, so a cropped export is still lossless. The export resolution defaults to the cropped size.

Lossless H.264 uses x264's fastest preset. Lossless frames are identical at every preset; slower presets only make the file smaller, at roughly three times the export time.

Lossless H.264 can be saved as MOV (the default) or MP4; ProRes is MOV only. MOV audio is uncompressed 24-bit PCM. MP4 can't reliably hold uncompressed audio, so MP4 exports use ALAC, which decodes to exactly the same samples. Clips with a different resolution or frame rate from the export settings are scaled or converted to match, so record every take with the same settings to keep the export lossless.

Files the browser cannot play, such as ProRes, get a preview copy made in the background. The preview copy is only for watching in the editor.
