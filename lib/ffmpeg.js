import { spawn } from 'node:child_process';

export const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
export const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

export class CancelledError extends Error {
    constructor() {
        super('Cancelled');
    }
}

/**
 * Runs a command and resolves with its stdout. With `onProgress`, stdout is
 * parsed as ffmpeg `-progress pipe:1` output and reported in seconds instead.
 * With `onData`, raw stdout chunks are streamed to the callback.
 */
export function run(cmd, args, { onProgress, onData, signal } = {}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new CancelledError());

        const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks = [];
        let stderr = '';
        let pending = '';

        const abort = () => child.kill('SIGKILL');
        signal?.addEventListener('abort', abort, { once: true });

        child.stdout.on('data', (data) => {
            if (onData) return onData(data);
            if (!onProgress) return chunks.push(data);

            pending += data;
            const lines = pending.split('\n');
            pending = lines.pop();
            const values = {};
            for (const line of lines) {
                const [key, value] = line.split('=');
                values[key] = value?.trim();
            }
            const us = Number(values.out_time_us ?? values.out_time_ms);
            if (Number.isFinite(us) && us >= 0) onProgress(us / 1e6, values.speed);
        });
        child.stderr.on('data', (data) => {
            stderr = (stderr + data).slice(-20000);
        });
        child.on('error', (error) => {
            signal?.removeEventListener('abort', abort);
            reject(error.code === 'ENOENT' ? new Error(`${cmd} was not found. Install ffmpeg (brew install ffmpeg) or set FFMPEG_PATH and FFPROBE_PATH.`) : error);
        });
        child.on('close', (code) => {
            signal?.removeEventListener('abort', abort);
            if (signal?.aborted) return reject(new CancelledError());
            if (code === 0) return resolve(Buffer.concat(chunks));
            const tail = stderr.trim().split('\n').slice(-12).join('\n');
            reject(new Error(`${cmd} exited with code ${code}\n${tail}`));
        });
    });
}

export async function checkTools() {
    const encoders = (await run(FFMPEG, ['-hide_banner', '-encoders'])).toString();
    await run(FFPROBE, ['-version']);
    return {
        libx264: /\slibx264\s/.test(encoders),
        libx264rgb: /\slibx264rgb\s/.test(encoders),
        prores: /\sprores_ks\s/.test(encoders),
    };
}
