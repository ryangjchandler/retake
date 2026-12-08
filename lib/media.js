import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FFMPEG, FFPROBE, run } from './ffmpeg.js';

export const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi', '.mts', '.m2ts', '.ts', '.mxf']);

// Codecs, containers, and pixel formats Chrome and Safari can decode directly.
// Anything else gets a preview proxy; exports always read the original file.
const BROWSER_CODECS = new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1']);
const BROWSER_CONTAINERS = new Set(['.mp4', '.mov', '.m4v', '.webm']);
const BROWSER_PIX_FMTS = new Set(['yuv420p', 'yuvj420p', 'nv12']);

const STANDARD_FPS = [
    [24000, 1001], [24, 1], [25, 1], [30000, 1001], [30, 1], [48, 1],
    [50, 1], [60000, 1001], [60, 1], [100, 1], [120000, 1001], [120, 1],
];

const WAVE_RATE = 100; // waveform peaks per second
const WAVE_SAMPLE_RATE = 8000;

let cacheDir;
const registry = new Map();
const inflight = new Map();

export function setCacheDir(dir) {
    cacheDir = dir;
}

export function getMedia(id) {
    return registry.get(id);
}

export function publicInfo(media) {
    const { proxyJob, ...info } = media;
    return info;
}

function hash(value) {
    return crypto.createHash('sha1').update(value).digest('hex');
}

function parseRate(rate) {
    const [num, den = 1] = String(rate || '').split('/').map(Number);
    return num > 0 && den > 0 ? num / den : 0;
}

// Screen recordings are often variable frame rate, so snap the reported rate
// to the nearest standard one when it is close.
function frameRate(stream) {
    for (const value of [parseRate(stream.r_frame_rate), parseRate(stream.avg_frame_rate)]) {
        if (!value || value > 240) continue;
        const [num, den] = STANDARD_FPS.reduce((best, fps) =>
            Math.abs(fps[0] / fps[1] - value) < Math.abs(best[0] / best[1] - value) ? fps : best);
        if (Math.abs(num / den - value) / value < 0.02) return { fps: num / den, fpsRational: `${num}/${den}` };
    }
    const value = parseRate(stream.avg_frame_rate) || 30;
    return { fps: value, fpsRational: stream.avg_frame_rate || '30/1' };
}

function rotation(stream) {
    const matrix = (stream.side_data_list || []).find((data) => data.rotation !== undefined);
    return Number(matrix?.rotation ?? stream.tags?.rotate ?? 0);
}

async function probe(file) {
    const output = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
    return JSON.parse(output.toString());
}

export async function registerMedia(file) {
    const absolute = path.resolve(file);
    const stat = await fs.stat(absolute);
    if (!stat.isFile()) throw new Error(`${absolute} is not a file`);

    const id = hash(absolute).slice(0, 16);
    const existing = registry.get(id);
    if (existing && existing.size === stat.size && existing.mtimeMs === stat.mtimeMs) return existing;

    const data = await probe(absolute);
    const video = data.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
    if (!video) throw new Error(`${path.basename(absolute)} has no video stream`);
    const audio = data.streams.find((s) => s.codec_type === 'audio');

    const rotate = Math.abs(rotation(video)) % 180 === 90;
    const ext = path.extname(absolute).toLowerCase();
    const duration = Number(data.format.duration || video.duration || 0);
    const pixFmt = video.pix_fmt || 'yuv420p';

    const media = {
        id,
        path: absolute,
        name: path.basename(absolute),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        cacheKey: hash(`${absolute}:${stat.size}:${stat.mtimeMs}`).slice(0, 20),
        duration,
        width: rotate ? video.height : video.width,
        height: rotate ? video.width : video.height,
        ...frameRate(video),
        videoCodec: video.codec_name,
        pixFmt,
        colorRange: video.color_range,
        colorSpace: video.color_space,
        colorPrimaries: video.color_primaries,
        colorTransfer: video.color_transfer,
        hasAudio: Boolean(audio),
        audioCodec: audio?.codec_name ?? null,
        sampleRate: audio ? Number(audio.sample_rate) : null,
        channels: audio?.channels ?? 0,
        needsProxy: !BROWSER_CODECS.has(video.codec_name) || !BROWSER_CONTAINERS.has(ext) || !BROWSER_PIX_FMTS.has(pixFmt),
        proxy: { state: 'none', progress: 0 },
    };

    registry.set(id, media);
    if (await exists(proxyPath(media))) media.proxy = { state: 'ready', progress: 1 };
    return media;
}

async function exists(file) {
    try {
        await fs.access(file);
        return true;
    } catch {
        return false;
    }
}

function once(key, fn) {
    if (!inflight.has(key)) {
        inflight.set(key, fn().finally(() => inflight.delete(key)));
    }
    return inflight.get(key);
}

async function cached(file, build) {
    if (await exists(file)) return file;
    return once(file, async () => {
        await fs.mkdir(cacheDir, { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await build(tmp);
        await fs.rename(tmp, file);
        return file;
    });
}

/**
 * Peak levels for drawing waveforms: one byte per 1/100 s, mapped from
 * -60 dBFS (0) to 0 dBFS (255) so quiet speech is still visible.
 */
export async function waveform(media) {
    if (!media.hasAudio) return { rate: WAVE_RATE, peaks: '' };

    const file = path.join(cacheDir, `${media.cacheKey}.wave`);
    await cached(file, async (tmp) => {
        const bucket = WAVE_SAMPLE_RATE / WAVE_RATE;
        const peaks = [];
        let leftover = Buffer.alloc(0);
        let count = 0;
        let peak = 0;

        await run(FFMPEG, [
            '-v', 'error', '-i', media.path, '-map', '0:a:0',
            '-ac', '1', '-ar', String(WAVE_SAMPLE_RATE), '-f', 's16le', '-',
        ], {
            onData(chunk) {
                const data = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
                const usable = data.length - (data.length % 2);
                for (let i = 0; i < usable; i += 2) {
                    peak = Math.max(peak, Math.abs(data.readInt16LE(i)));
                    if (++count === bucket) {
                        peaks.push(peak);
                        count = 0;
                        peak = 0;
                    }
                }
                leftover = data.subarray(usable);
            },
        });
        if (count) peaks.push(peak);

        const bytes = Buffer.alloc(peaks.length);
        peaks.forEach((value, i) => {
            const db = value > 0 ? 20 * Math.log10(value / 32768) : -60;
            bytes[i] = Math.round(Math.min(1, Math.max(0, (db + 60) / 60)) * 255);
        });
        await fs.writeFile(tmp, bytes);
    });

    return { rate: WAVE_RATE, peaks: (await fs.readFile(file)).toString('base64') };
}

/**
 * The speech level of a file in dBFS: the mean power of 50 ms blocks, gated
 * like EBU R 128 so pauses and breaths don't pull it down. Voice cleanup sets
 * its thresholds relative to this, so they suit quiet and loud recordings.
 */
export async function voiceLevel(media) {
    const file = path.join(cacheDir, `${media.cacheKey}.level`);
    await cached(file, async (tmp) => {
        const block = WAVE_SAMPLE_RATE / 20;
        const powers = [];
        let leftover = Buffer.alloc(0);
        let count = 0;
        let sum = 0;
        await run(FFMPEG, [
            '-v', 'error', '-i', media.path, '-map', '0:a:0',
            '-ac', '1', '-ar', String(WAVE_SAMPLE_RATE), '-f', 's16le', '-',
        ], {
            onData(chunk) {
                const data = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
                const usable = data.length - (data.length % 2);
                for (let i = 0; i < usable; i += 2) {
                    const v = data.readInt16LE(i) / 32768;
                    sum += v * v;
                    if (++count === block) {
                        powers.push(sum / block);
                        count = 0;
                        sum = 0;
                    }
                }
                leftover = data.subarray(usable);
            },
        });
        const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
        const audible = powers.filter((p) => p > 1e-5); // above -50 dBFS
        const gate = audible.length ? mean(audible) / 10 : 0; // 10 dB under their mean
        const speech = audible.filter((p) => p > gate);
        await fs.writeFile(tmp, (speech.length ? 10 * Math.log10(mean(speech)) : -30).toFixed(2));
    });
    return Number(await fs.readFile(file, 'utf8'));
}

export async function thumbnail(media) {
    const file = path.join(cacheDir, `${media.cacheKey}.jpg`);
    return cached(file, (tmp) => run(FFMPEG, [
        '-v', 'error', '-ss', String(Math.min(1, media.duration * 0.1)), '-i', media.path,
        '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '5', '-f', 'mjpeg', '-y', tmp,
    ]));
}

export function proxyPath(media) {
    return path.join(cacheDir, `${media.cacheKey}.proxy.mp4`);
}

/** Starts building a browser-playable preview copy; exports never use it. */
export function startProxy(media) {
    if (media.proxy.state === 'running' || media.proxy.state === 'ready') return;
    media.proxy = { state: 'running', progress: 0 };

    cached(proxyPath(media), (tmp) => run(FFMPEG, [
        '-v', 'error', '-nostdin', '-y', '-i', media.path,
        '-map', '0:v:0', '-map', '0:a:0?',
        '-vf', "scale=-2:'min(1080,ih)',format=yuv420p",
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-g', '15',
        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart',
        '-progress', 'pipe:1', '-nostats', '-f', 'mp4', tmp,
    ], {
        onProgress(seconds) {
            media.proxy.progress = Math.min(0.99, seconds / media.duration);
        },
    })).then(
        () => { media.proxy = { state: 'ready', progress: 1 }; },
        (error) => { media.proxy = { state: 'error', progress: 0, error: error.message }; },
    );
}
