import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

// Uploads exports to Bunny Stream with tus, so a dropped connection resumes
// from the last chunk instead of starting a multi-gigabyte file again. Jobs
// run in this server process: closing the browser does not stop them.

const API = (process.env.BUNNY_STREAM_API_URL || 'https://video.bunnycdn.com').replace(/\/$/, '');
const DEFAULT_LIBRARY_ID = '304835'; // the library the site embeds, as in scripts/download-originals.py
const CHUNK = 64 * 1024 * 1024;
const RETRY_DELAYS = [1, 3, 10, 30, 60, 60, 60]; // seconds, per chunk
const ENCODE_POLL_MS = 5000;

// Bunny's VideoModelStatus values.
const STATUS = { 0: 'created', 1: 'uploaded', 2: 'processing', 3: 'transcoding', 4: 'finished', 5: 'error', 6: 'upload failed', 7: 'processing', 8: 'finished' };

let settingsFile;
const jobs = new Map();

export function setSettingsFile(file) {
    settingsFile = file;
}

async function readSettings() {
    try {
        return JSON.parse(await fs.readFile(settingsFile, 'utf8'));
    } catch {
        return {};
    }
}

/** Environment variables win over the key saved from the editor. */
async function credentials() {
    const saved = (await readSettings()).bunny || {};
    const apiKey = process.env.BUNNY_STREAM_API_KEY || saved.apiKey || '';
    const libraryId = String(process.env.BUNNY_LIBRARY_ID || saved.libraryId || DEFAULT_LIBRARY_ID);
    return { apiKey, libraryId, fromEnv: Boolean(process.env.BUNNY_STREAM_API_KEY) };
}

/** What the browser may know: never the key itself. */
export async function bunnyStatus() {
    const { apiKey, libraryId, fromEnv } = await credentials();
    return { configured: Boolean(apiKey), libraryId, fromEnv };
}

export async function saveBunnySettings({ libraryId, apiKey }) {
    const settings = await readSettings();
    const id = String(libraryId || '').trim();
    if (!/^\d+$/.test(id)) throw Object.assign(new Error('The library ID is a number, such as 304835'), { status: 400 });
    settings.bunny = { libraryId: id, apiKey: String(apiKey || '').trim() || settings.bunny?.apiKey || '' };
    if (!settings.bunny.apiKey) throw Object.assign(new Error('Enter the library API key'), { status: 400 });
    // Check the pair works now, rather than when an export finishes.
    await api(settings.bunny, 'GET', '/videos?page=1&itemsPerPage=1').catch((error) => {
        throw Object.assign(error, { status: 400 });
    });
    await fs.mkdir(path.dirname(settingsFile), { recursive: true });
    await fs.writeFile(settingsFile, JSON.stringify(settings, null, 2), { mode: 0o600 });
    return bunnyStatus();
}

export function listUploads() {
    return [...jobs.values()].map(publicJob).sort((a, b) => b.startedAt - a.startedAt);
}

export function getUpload(id) {
    const job = jobs.get(id);
    return job ? publicJob(job) : null;
}

function publicJob({ controller, samples, ...info }) {
    return info;
}

export function cancelUpload(id) {
    jobs.get(id)?.controller.abort();
}

export function dismissUpload(id) {
    const job = jobs.get(id);
    if (job && !['uploading', 'encoding'].includes(job.state)) jobs.delete(id);
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('Cancelled'));
    }, { once: true });
});

async function api(creds, method, url, body, signal) {
    const res = await fetch(`${API}/library/${creds.libraryId}${url}`, {
        method,
        signal,
        headers: { AccessKey: creds.apiKey, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        const hint = res.status === 401 ? ' Check the library ID and API key.' : '';
        throw new Error(`Bunny returned ${res.status} ${res.statusText}${text ? `: ${text.slice(0, 200)}` : ''}.${hint}`);
    }
    return res.status === 204 ? {} : res.json();
}

function tusHeaders(creds, videoId) {
    const expire = Math.floor(Date.now() / 1000) + 24 * 3600;
    const signature = crypto.createHash('sha256').update(`${creds.libraryId}${creds.apiKey}${expire}${videoId}`).digest('hex');
    return {
        'Tus-Resumable': '1.0.0',
        AuthorizationSignature: signature,
        AuthorizationExpire: String(expire),
        LibraryId: creds.libraryId,
        VideoId: videoId,
    };
}

async function tus(method, url, headers, signal) {
    const res = await fetch(url, { method, headers, signal });
    if (res.status >= 300) throw Object.assign(new Error(`Bunny upload returned ${res.status} ${await res.text().catch(() => '')}`.trim()), { status: res.status });
    return res;
}

/** Sends bytes [offset, end) of the file, counting them as the socket takes them. */
function patch(url, headers, file, offset, end, onBytes, signal) {
    return new Promise((resolve, reject) => {
        const target = new URL(url);
        const req = (target.protocol === 'http:' ? http : https).request(target, {
            method: 'PATCH',
            signal,
            headers: { ...headers, 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset), 'Content-Length': String(end - offset) },
        }, (res) => {
            res.resume();
            res.on('end', () => {
                const next = Number(res.headers['upload-offset']);
                if (res.statusCode === 204 && Number.isFinite(next)) resolve(next);
                else reject(Object.assign(new Error(`Bunny upload returned ${res.statusCode}`), { status: res.statusCode }));
            });
        });
        req.on('error', reject);
        const stream = createReadStream(file, { start: offset, end: end - 1 });
        stream.on('data', (chunk) => onBytes(chunk.length));
        stream.on('error', reject);
        stream.pipe(req);
    });
}

export async function startUpload({ file, title }) {
    const creds = await credentials();
    if (!creds.apiKey) throw Object.assign(new Error('Set up Bunny Stream first'), { status: 400 });
    const size = (await fs.stat(file)).size;
    const job = {
        id: crypto.randomUUID(),
        state: 'uploading',
        title: String(title || path.basename(file, path.extname(file))).trim(),
        file,
        size,
        sent: 0,
        speed: 0,
        retries: 0,
        libraryId: creds.libraryId,
        videoId: null,
        encodeProgress: 0,
        error: null,
        startedAt: Date.now(),
        uploadedAt: null,
        finishedAt: null,
        controller: new AbortController(),
        samples: [],
    };
    jobs.set(job.id, job);
    run(job, creds).catch(() => {});
    return publicJob(job);
}

function countBytes(job, n) {
    job.sent += n;
    const now = Date.now();
    job.samples.push([now, job.sent]);
    while (job.samples.length > 2 && now - job.samples[0][0] > 5000) job.samples.shift();
    const [t0, b0] = job.samples[0];
    if (now > t0) job.speed = Math.max(0, ((job.sent - b0) / (now - t0)) * 1000);
}

async function run(job, creds) {
    const { signal } = job.controller;
    try {
        const video = await api(creds, 'POST', '/videos', { title: job.title }, signal);
        job.videoId = video.guid;

        const ext = path.extname(job.file).toLowerCase();
        const b64 = (value) => Buffer.from(value).toString('base64');
        const created = await tus('POST', `${API}/tusupload`, {
            ...tusHeaders(creds, job.videoId),
            'Upload-Length': String(job.size),
            'Upload-Metadata': `filetype ${b64(ext === '.mp4' ? 'video/mp4' : 'video/quicktime')},title ${b64(job.title)}`,
        }, signal);
        const location = new URL(created.headers.get('location'), `${API}/`).href;

        let offset = 0;
        while (offset < job.size) {
            let attempt = 0;
            for (;;) {
                try {
                    offset = await patch(location, tusHeaders(creds, job.videoId), job.file, offset, Math.min(job.size, offset + CHUNK), (n) => countBytes(job, n), signal);
                    job.sent = offset;
                    break;
                } catch (error) {
                    if (signal.aborted) throw error;
                    if (error.status && error.status < 500 && error.status !== 409 && error.status !== 423) throw error;
                    if (attempt >= RETRY_DELAYS.length) throw error;
                    job.retries += 1;
                    job.error = `Connection problem, retrying… (${error.message})`;
                    await sleep(RETRY_DELAYS[attempt++] * 1000, signal);
                    // Ask Bunny how much arrived, and carry on from there.
                    const head = await tus('HEAD', location, tusHeaders(creds, job.videoId), signal).catch(() => null);
                    const known = Number(head?.headers.get('upload-offset'));
                    if (Number.isFinite(known)) offset = known;
                    job.sent = offset;
                    job.samples = [];
                    job.error = null;
                }
            }
        }

        job.state = 'encoding';
        job.uploadedAt = Date.now();
        job.speed = 0;
        for (;;) {
            await sleep(ENCODE_POLL_MS, signal);
            let info;
            try {
                info = await api(creds, 'GET', `/videos/${job.videoId}`, null, signal);
            } catch (error) {
                if (signal.aborted) throw error;
                continue; // a missed poll is not a failed encode
            }
            job.encodeProgress = Math.max(job.encodeProgress, Number(info.encodeProgress) || 0);
            const status = STATUS[info.status] || 'processing';
            if (status === 'finished') break;
            if (status === 'error' || status === 'upload failed') throw new Error(`Bunny could not encode the video (${status})`);
        }
        job.encodeProgress = 100;
        job.state = 'done';
    } catch (error) {
        job.state = signal.aborted ? 'cancelled' : 'error';
        job.error = signal.aborted ? null : error.message;
        // A stopped upload leaves an empty video in the library, so remove it.
        if (job.videoId && !job.uploadedAt) await api(creds, 'DELETE', `/videos/${job.videoId}`).catch(() => {});
    } finally {
        job.finishedAt = Date.now();
    }
}
