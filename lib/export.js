import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CancelledError, FFMPEG, run } from './ffmpeg.js';
import { getMedia, voiceLevel } from './media.js';
import { startUpload } from './bunny.js';

export const FORMATS = {
    lossless: { label: 'Lossless H.264', containers: ['mov', 'mp4'] },
    prores: { label: 'ProRes 422 HQ', containers: ['mov'] },
};

// x264 encodes these losslessly as they are; anything else maps to the
// closest format that keeps every sample.
const X264_PIX_FMTS = new Set([
    'yuv420p', 'yuvj420p', 'yuv422p', 'yuvj422p', 'yuv444p', 'yuvj444p',
    'yuv420p10le', 'yuv422p10le', 'yuv444p10le', 'gray',
]);
const X264_PIX_FMT_MAP = { nv12: 'yuv420p', nv21: 'yuv420p', p010le: 'yuv420p10le', yuva420p: 'yuv420p', yuva444p10le: 'yuv444p10le' };
const RGB_PIX_FMT = /^(rgb|bgr|argb|abgr|rgba|bgra|gbrp|0rgb|rgb0|bgr0|0bgr)/;

const jobs = new Map();

export function getJob(id) {
    const job = jobs.get(id);
    if (!job) return null;
    const { controller, ...info } = job;
    return info;
}

export function cancelJob(id) {
    jobs.get(id)?.controller.abort();
}

function videoCodecArgs(format, pixFmt) {
    if (format === 'prores') {
        const is444 = /444/.test(pixFmt) || RGB_PIX_FMT.test(pixFmt);
        return is444
            ? ['-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuv444p10le', '-vendor', 'apl0']
            : ['-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le', '-vendor', 'apl0'];
    }
    // At -qp 0 every preset gives identical frames; slower ones only make a
    // smaller file. ultrafast encodes about 3.5x faster than fast for about
    // 1.8x the size.
    if (RGB_PIX_FMT.test(pixFmt)) {
        return ['-c:v', 'libx264rgb', '-preset', 'ultrafast', '-qp', '0', '-pix_fmt', 'rgb24'];
    }
    const target = X264_PIX_FMTS.has(pixFmt) ? pixFmt : (X264_PIX_FMT_MAP[pixFmt] ?? 'yuv420p');
    return ['-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-pix_fmt', target];
}

function colorArgs(media) {
    const args = [];
    const add = (flag, value) => {
        if (value && value !== 'unknown' && value !== 'reserved') args.push(flag, value);
    };
    add('-color_primaries', media.colorPrimaries);
    add('-color_trc', media.colorTransfer);
    add('-colorspace', media.colorSpace);
    add('-color_range', media.colorRange);
    return args;
}

const seconds = (value) => value.toFixed(6);
const gain = (db) => Math.pow(10, db / 20);

// Thresholds in dB relative to each recording's speech level (voiceLevel in
// media.js). Breaths are [threshold, most reduction].
const PLOSIVE_LEVELS = { light: 0, medium: -4, strong: -8 };
const BREATH_LEVELS = { light: [-22, 8], medium: [-17, 12], strong: [-13, 18] };

export const cleanupEnabled = (cleanup = {}) =>
    Boolean(cleanup.lowCut || cleanup.plosives in PLOSIVE_LEVELS || cleanup.breaths in BREATH_LEVELS);

/** Audio filters for voice cleanup, to join with commas into a filter graph. */
export function cleanupFilters(cleanup = {}, level = -20) {
    const filters = [];
    if (cleanup.lowCut) filters.push('highpass=f=80');
    if (cleanup.plosives in PLOSIVE_LEVELS) {
        // Compress only the band below 160 Hz, hard and fast, so the thump of
        // a "p" or "b" is held near the level speech normally has there.
        const threshold = Math.max(0.001, gain(level + PLOSIVE_LEVELS[cleanup.plosives]));
        filters.push(
            'acrossover=split=160:order=4th[plo][phi];'
            + `[plo]acompressor=threshold=${threshold.toFixed(6)}:ratio=20:attack=0.5:release=80:knee=2[plc];`
            + '[plc][phi]amix=inputs=2:normalize=0',
        );
    }
    if (cleanup.breaths in BREATH_LEVELS) {
        // A gentle downward expander: breaths get quieter, not cut to silence.
        const [offset, reduction] = BREATH_LEVELS[cleanup.breaths];
        filters.push(`agate=threshold=${gain(level + offset).toFixed(6)}:ratio=4:range=${gain(-reduction).toFixed(4)}:attack=5:release=120:knee=2`);
    }
    return filters;
}

/** A few seconds of a file's audio with cleanup applied, as WAV on stdout. */
export function cleanupPreviewArgs(media, cleanup, level, start, duration) {
    const filters = ['aformat=channel_layouts=stereo', ...cleanupFilters(cleanup, level)];
    return [
        '-v', 'error', '-nostdin', '-ss', seconds(start), '-t', seconds(duration), '-i', media.path,
        '-filter_complex', `[0:a:0]${filters.join(',')}[a]`, '-map', '[a]',
        '-c:a', 'pcm_s16le', '-f', 'wav', '-',
    ];
}
const even = (value) => Math.round(value / 2) * 2;

/**
 * The area of a frame left after cropping. The crop is stored as fractions of
 * the frame so one setting fits clips of any size; offsets and sizes are even
 * so 4:2:0 chroma stays aligned and every kept pixel is copied unchanged.
 * Keep in sync with cropRect in public/app.js.
 */
export function cropRect(media, crop = {}) {
    const x = even((crop.left || 0) * media.width);
    const y = even((crop.top || 0) * media.height);
    const w = Math.max(16, media.width - x - even((crop.right || 0) * media.width));
    const h = Math.max(16, media.height - y - even((crop.bottom || 0) * media.height));
    return { x, y, w: w - (w % 2), h: h - (h % 2) };
}

/**
 * One ffmpeg run per timeline clip. Cut points sit on frame boundaries, so the
 * input seek starts a quarter frame early: the frame at `in` is the first one
 * kept, the frame at `out` the first one dropped, matching the preview.
 */
export function segmentArgs(clip, media, settings, output, level) {
    const duration = clip.out - clip.in;
    const quarterFrame = 0.25 / media.fps;
    const start = Math.max(0, clip.in - quarterFrame);
    // Audio has no frames to snap to, so it skips the early start exactly.
    const audioOffset = clip.in - start;
    const fadeIn = Math.min(clip.fadeIn || 0, duration);
    const fadeOut = Math.min(clip.fadeOut || 0, duration - fadeIn);
    const { width, height, fps, sampleRate } = settings;

    const video = [`fps=${fps}:start_time=0`];
    const rect = cropRect(media, settings.crop);
    if (rect.w !== media.width || rect.h !== media.height) video.push(`crop=${rect.w}:${rect.h}:${rect.x}:${rect.y}:exact=1`);
    if (rect.w !== width || rect.h !== height) {
        video.push(
            `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos`,
            `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`,
            'setsar=1',
        );
    }
    video.push(`tpad=stop_mode=clone:stop_duration=${seconds(duration)}`, `trim=duration=${seconds(duration)}`, 'setpts=PTS-STARTPTS');
    if (fadeIn > 0) video.push(`fade=t=in:st=0:d=${seconds(fadeIn)}`);
    if (fadeOut > 0) video.push(`fade=t=out:st=${seconds(duration - fadeOut)}:d=${seconds(fadeOut)}`);

    const audio = [
        `atrim=start=${seconds(audioOffset)}`, 'asetpts=PTS-STARTPTS',
        `aformat=sample_rates=${sampleRate}:channel_layouts=stereo`,
        ...(media.hasAudio ? cleanupFilters(settings.cleanup, level) : []),
        'apad', `atrim=duration=${seconds(duration)}`, 'asetpts=PTS-STARTPTS',
    ];
    if (clip.fadeAudio !== false) {
        if (fadeIn > 0) audio.push(`afade=t=in:st=0:d=${seconds(fadeIn)}`);
        if (fadeOut > 0) audio.push(`afade=t=out:st=${seconds(duration - fadeOut)}:d=${seconds(fadeOut)}`);
    }

    // Read half a frame past the end so the last kept frame and the audio up
    // to `out` are both inside the window; trim then cuts at exactly `out`.
    const inputs = ['-ss', seconds(start), '-t', seconds(audioOffset + duration + quarterFrame), '-i', media.path];
    let audioInput = '0:a:0';
    if (!media.hasAudio) {
        inputs.push('-f', 'lavfi', '-t', seconds(duration), '-i', `anullsrc=r=${sampleRate}:cl=stereo`);
        audioInput = '1:a';
    }

    return [
        '-v', 'error', '-nostdin', '-y', ...inputs,
        '-filter_complex', `[0:v:0]${video.join(',')}[v];[${audioInput}]${audio.join(',')}[a]`,
        '-map', '[v]', '-map', '[a]',
        ...videoCodecArgs(settings.format, settings.pixFmt),
        ...settings.colorArgs,
        // MP4 has no widely supported uncompressed audio, so it gets ALAC,
        // which is lossless too. 24-bit samples are stored in s32p.
        ...(settings.container === 'mp4' ? ['-c:a', 'alac', '-sample_fmt', 's32p'] : ['-c:a', 'pcm_s24le']),
        '-progress', 'pipe:1', '-nostats', '-f', 'mov', output,
    ];
}

export async function startExport({ clips, output }) {
    if (!clips?.length) throw new Error('The timeline is empty');
    if (!FORMATS[output.format]) throw new Error(`Unknown format ${output.format}`);
    const containers = FORMATS[output.format].containers;
    const container = containers.includes(output.container) ? output.container : containers[0];

    const resolved = clips.map((clip) => {
        const media = getMedia(clip.mediaId);
        if (!media) throw new Error('A clip refers to media that is not loaded; reload the project');
        if (!(clip.out > clip.in)) throw new Error(`A clip from ${media.name} has no duration`);
        return { clip, media };
    });

    const dir = path.resolve(output.dir);
    const name = String(output.name || 'export').replace(/[/\\]/g, '-').replace(/\.(mov|mp4)$/i, '');
    const file = path.join(dir, `${name}.${container}`);
    await fs.mkdir(dir, { recursive: true });
    if (!output.overwrite) {
        try {
            await fs.access(file);
            const error = new Error(`${file} already exists`);
            error.status = 409;
            throw error;
        } catch (error) {
            if (error.status === 409) throw error;
        }
    }

    const first = resolved[0].media;
    const withAudio = resolved.find(({ media }) => media.hasAudio)?.media;
    const crop = output.crop || {};
    const settings = {
        format: output.format,
        container,
        crop,
        cleanup: output.cleanup || {},
        width: Number(output.width) || cropRect(first, crop).w,
        height: Number(output.height) || cropRect(first, crop).h,
        fps: output.fps || first.fpsRational,
        sampleRate: withAudio?.sampleRate || 48000,
        pixFmt: first.pixFmt,
        colorArgs: colorArgs(first),
    };

    const id = crypto.randomUUID();
    const job = {
        id,
        state: 'running',
        progress: 0,
        segment: 0,
        segments: resolved.length,
        speed: null,
        output: file,
        size: 0,
        error: null,
        // With output.upload, the finished file goes to Bunny Stream.
        upload: output.upload ? { title: String(output.upload.title || name) } : null,
        uploadId: null,
        uploadError: null,
        startedAt: Date.now(),
        finishedAt: null,
        controller: new AbortController(),
    };
    jobs.set(id, job);

    render(job, resolved, settings, dir, name).catch(() => {});
    return getJob(id);
}

async function render(job, resolved, settings, dir, name) {
    const { signal } = job.controller;
    const total = resolved.reduce((sum, { clip }) => sum + clip.out - clip.in, 0);
    const parts = path.join(dir, `.${name}.parts-${job.id.slice(0, 8)}`);
    let done = 0;

    try {
        await fs.mkdir(parts, { recursive: true });
        const list = [];

        for (const [index, { clip, media }] of resolved.entries()) {
            job.segment = index + 1;
            const segment = path.join(parts, `${String(index).padStart(4, '0')}.mov`);
            const level = media.hasAudio && cleanupEnabled(settings.cleanup) ? await voiceLevel(media) : null;
            await run(FFMPEG, segmentArgs(clip, media, settings, segment, level), {
                signal,
                onProgress(time, speed) {
                    job.progress = Math.min(0.99, (done + Math.min(time, clip.out - clip.in)) / total);
                    job.speed = speed ?? job.speed;
                },
            });
            done += clip.out - clip.in;
            list.push(`file '${segment.replace(/'/g, "'\\''")}'`);
        }

        // Every segment has identical codec settings, so joining them is a
        // stream copy with no second encode.
        const listFile = path.join(parts, 'list.txt');
        const joined = path.join(parts, `output.${settings.container}`);
        await fs.writeFile(listFile, list.join('\n') + '\n');
        await run(FFMPEG, [
            '-v', 'error', '-nostdin', '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
            '-map', '0', '-c', 'copy', '-movflags', '+faststart', '-f', settings.container, joined,
        ], { signal });
        await fs.rename(joined, job.output);

        job.size = (await fs.stat(job.output)).size;
        job.progress = 1;
        // Start the upload before reporting done, so the browser sees its ID.
        if (job.upload) {
            await startUpload({ file: job.output, title: job.upload.title }).then(
                (upload) => { job.uploadId = upload.id; },
                (error) => { job.uploadError = error.message; },
            );
        }
        job.state = 'done';
    } catch (error) {
        job.state = error instanceof CancelledError ? 'cancelled' : 'error';
        job.error = error instanceof CancelledError ? null : error.message;
    } finally {
        job.finishedAt = Date.now();
        await fs.rm(parts, { recursive: true, force: true }).catch(() => {});
    }
}
