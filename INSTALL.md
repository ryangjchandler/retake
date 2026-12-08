# Installing Retake

## Requirements

- Node 20 or newer
- ffmpeg, including ffprobe (`brew install ffmpeg` on macOS)

Retake has no npm dependencies, so there is nothing to `npm install`.

## Running it

```sh
git clone https://github.com/ryangjchandler/retake.git
cd retake
npm start
```

Then open http://127.0.0.1:4777. Retake only accepts connections from your own computer.

To use another port, run `npm start -- --port 5000`. If ffmpeg is not on your `PATH`, set `FFMPEG_PATH` and `FFPROBE_PATH` to its two programs.

## Bunny Stream

Uploading to Bunny Stream needs your video library's ID and API key. In the Bunny dashboard, open **Stream**, pick your library, and open its **API** tab. Use the library's own key, not the account API key.

In Retake, open **Export** and click **Set up…** in the Bunny Stream section. Retake checks the key with Bunny when you save it.

You can set them in the environment instead:

```sh
BUNNY_STREAM_API_KEY=your-library-key BUNNY_LIBRARY_ID=123456 npm start
```

The environment variables win over the key saved in Retake.

Uploads run inside Retake's server. Closing the browser tab doesn't stop them, but quitting `npm start` does.

## Where Retake keeps things

All of these sit in the Retake folder, and git ignores them.

| Path | Contents |
| --- | --- |
| `projects/` | Your projects, which store paths to your original recordings |
| `presets/` | Saved presets |
| `settings.json` | Bunny Stream library ID and API key |
| `.cache/` | Thumbnails, waveforms, and preview copies. Safe to delete at any time. |

To keep projects or presets somewhere else, set `VIDEO_EDITOR_PROJECTS`, `VIDEO_EDITOR_PRESETS`, `VIDEO_EDITOR_SETTINGS`, or `VIDEO_EDITOR_CACHE` to another path.
