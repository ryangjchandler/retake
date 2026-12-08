# Installing Retake

## Requirements

- Node 20.12 or newer
- ffmpeg, including ffprobe (`brew install ffmpeg` on macOS)

Retake has no npm dependencies, so there is nothing to `npm install`.

## Running it

```sh
git clone https://github.com/ryangjchandler/retake.git
cd retake
npm start
```

Then open http://127.0.0.1:4777. Retake only accepts connections from your own computer.

To use another port, run `npm start -- --port 5000`.

## Configuration

Every setting is optional. To change one, copy `.env.example` to `.env` and fill it in; the example lists every setting with a short explanation. Retake reads `.env` when it starts, and variables set in your shell take precedence over it.

```sh
cp .env.example .env
```

If ffmpeg is not on your `PATH`, set `FFMPEG_PATH` and `FFPROBE_PATH` to its two programs.

## Bunny Stream

Uploading to Bunny Stream needs your video library's ID and API key. In the Bunny dashboard, open **Stream**, pick your library, and open its **API** tab. Use the library's own key, not the account API key.

In Retake, open **Export** and click **Set up…** in the Bunny Stream section. Retake checks the key with Bunny when you save it.

You can put `BUNNY_STREAM_API_KEY` and `BUNNY_LIBRARY_ID` in `.env` instead. Those win over the key saved in Retake.

Uploads run inside Retake's server. Closing the browser tab doesn't stop them, but quitting `npm start` does.

## Where Retake keeps things

All of these sit in the Retake folder, and git ignores them.

| Path | Contents |
| --- | --- |
| `projects/` | Your projects, which store paths to your original recordings |
| `presets/` | Saved presets |
| `settings.json` | Bunny Stream library ID and API key |
| `.cache/` | Thumbnails, waveforms, and preview copies. Safe to delete at any time. |

To keep any of them somewhere else, set `RETAKE_PROJECTS`, `RETAKE_PRESETS`, `RETAKE_SETTINGS`, or `RETAKE_CACHE` in `.env` to an absolute path.
