#!/usr/bin/env node
/**
 * Local video editor. Serves the editor UI and a small JSON API that probes,
 * previews, and renders the original clips with ffmpeg.
 *
 *   node video-editor/server.js [--port 4777] [--host 127.0.0.1]
 */
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FFMPEG, checkTools, run } from './lib/ffmpeg.js';
import { VIDEO_EXTENSIONS, getMedia, proxyPath, publicInfo, registerMedia, setCacheDir, startProxy, thumbnail, voiceLevel, waveform } from './lib/media.js';
import { FORMATS, cancelJob, cleanupPreviewArgs, getJob, startExport } from './lib/export.js';
import { bunnyStatus, cancelUpload, dismissUpload, listUploads, saveBunnySettings, setSettingsFile, startUpload } from './lib/bunny.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const PROJECTS = path.resolve(process.env.VIDEO_EDITOR_PROJECTS || path.join(ROOT, 'projects'));
const PRESETS = path.resolve(process.env.VIDEO_EDITOR_PRESETS || path.join(ROOT, 'presets'));
setCacheDir(path.resolve(process.env.VIDEO_EDITOR_CACHE || path.join(ROOT, '.cache')));
setSettingsFile(path.resolve(process.env.VIDEO_EDITOR_SETTINGS || path.join(ROOT, 'settings.json')));

const args = process.argv.slice(2);
const option = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : fallback;
};
const PORT = Number(option('port', process.env.PORT || 4777));
const HOST = option('host', process.env.HOST || '127.0.0.1');

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.jpg': 'image/jpeg',
    '.json': 'application/json',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
};

let tools;

function send(res, status, body, headers = {}) {
    const json = typeof body !== 'string' && !Buffer.isBuffer(body);
    res.writeHead(status, { 'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8', ...headers });
    res.end(json ? JSON.stringify(body) : body);
}

async function readJson(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

function expandHome(value) {
    return value.startsWith('~') ? path.join(os.homedir(), value.slice(1)) : value;
}

const naturally = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

async function sendFile(req, res, file, type) {
    const stat = await fs.stat(file);
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    const headers = { 'Content-Type': type || MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };

    if (!range) {
        res.writeHead(200, { ...headers, 'Content-Length': stat.size });
        return createReadStream(file).pipe(res);
    }
    let start = range[1] ? Number(range[1]) : stat.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : stat.size - 1;
    start = Math.max(0, start);
    end = Math.min(end, stat.size - 1);
    if (start > end) return send(res, 416, 'Range not satisfiable', { 'Content-Range': `bytes */${stat.size}` });
    res.writeHead(206, { ...headers, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${stat.size}` });
    createReadStream(file, { start, end }).pipe(res);
}

async function listVideos(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
        .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
        .map((entry) => path.join(dir, entry.name))
        .sort(naturally);
}

function jsonFile(dir, name) {
    const safe = String(name).trim().replace(/[/\\:]/g, '-');
    if (!safe || safe.startsWith('.')) throw Object.assign(new Error('Invalid name'), { status: 400 });
    return path.join(dir, `${safe}.json`);
}

async function writeJson(dir, name, data) {
    await fs.mkdir(dir, { recursive: true });
    const file = jsonFile(dir, name);
    await fs.writeFile(`${file}.tmp`, JSON.stringify(data, null, 2));
    await fs.rename(`${file}.tmp`, file);
    return { ok: true };
}

async function removeJson(dir, name) {
    await fs.rm(jsonFile(dir, name), { force: true });
    return { ok: true };
}

const routes = [
    ['GET', /^\/api\/status$/, async () => ({
        tools,
        formats: FORMATS,
        home: os.homedir(),
        platform: process.platform,
        bunny: await bunnyStatus(),
        projectsDir: PROJECTS,
    })],

    ['GET', /^\/api\/browse$/, async (req, res, match, url) => {
        const dir = path.resolve(expandHome(url.searchParams.get('dir') || os.homedir()));
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const items = [];
        for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;
            const full = path.join(dir, entry.name);
            let isDir = entry.isDirectory();
            if (entry.isSymbolicLink()) isDir = await fs.stat(full).then((s) => s.isDirectory(), () => false);
            if (isDir) items.push({ name: entry.name, path: full, type: 'dir' });
            else if (VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) items.push({ name: entry.name, path: full, type: 'video' });
        }
        items.sort((a, b) => (a.type === b.type ? naturally(a.name, b.name) : a.type === 'dir' ? -1 : 1));
        return { dir, parent: path.dirname(dir) === dir ? null : path.dirname(dir), items };
    }],

    // Accepts files and folders; a folder adds every video in it, in name order.
    ['POST', /^\/api\/media$/, async (req) => {
        const { paths = [] } = await readJson(req);
        const files = [];
        const media = [];
        const errors = [];
        for (const value of paths) {
            const full = path.resolve(expandHome(value));
            try {
                const stat = await fs.stat(full);
                files.push(...(stat.isDirectory() ? await listVideos(full) : [full]));
            } catch (error) {
                errors.push({ path: full, error: error.code === 'ENOENT' ? 'File not found' : error.message });
            }
        }
        for (const file of files) {
            try {
                media.push(publicInfo(await registerMedia(file)));
            } catch (error) {
                errors.push({ path: file, error: error.message });
            }
        }
        return { media, errors };
    }],

    ['GET', /^\/api\/media\/(\w+)$/, async (req, res, [, id]) => publicInfo(findMedia(id))],
    ['GET', /^\/api\/media\/(\w+)\/waveform$/, async (req, res, [, id]) => waveform(findMedia(id))],
    ['GET', /^\/api\/media\/(\w+)\/thumbnail$/, async (req, res, [, id]) => sendFile(req, res, await thumbnail(findMedia(id)), 'image/jpeg')],
    ['GET', /^\/api\/media\/(\w+)\/cleanup-preview$/, async (req, res, [, id], url) => {
        const media = findMedia(id);
        if (!media.hasAudio) throw Object.assign(new Error(`${media.name} has no audio`), { status: 400 });
        const cleanup = JSON.parse(url.searchParams.get('cleanup') || '{}');
        const start = Math.max(0, Number(url.searchParams.get('start')) || 0);
        const duration = Math.min(30, Math.max(0.1, Number(url.searchParams.get('duration')) || 5));
        const wav = await run(FFMPEG, cleanupPreviewArgs(media, cleanup, await voiceLevel(media), start, duration));
        // ffmpeg can't seek back on a pipe to fill in the WAV sizes, so set them here.
        const data = wav.indexOf('data', 12);
        wav.writeUInt32LE(wav.length - 8, 4);
        if (data > 0) wav.writeUInt32LE(wav.length - data - 8, data + 4);
        return send(res, 200, wav, { 'Content-Type': 'audio/wav' });
    }],
    ['POST', /^\/api\/media\/(\w+)\/proxy$/, async (req, res, [, id]) => {
        const media = findMedia(id);
        startProxy(media);
        return publicInfo(media);
    }],

    // The preview plays the original file unless it needs a proxy and one is ready.
    ['GET', /^\/api\/media\/(\w+)\/video$/, async (req, res, [, id]) => {
        const media = findMedia(id);
        if (media.proxy.state === 'ready') return sendFile(req, res, proxyPath(media), 'video/mp4');
        return sendFile(req, res, media.path);
    }],

    ['POST', /^\/api\/export$/, async (req) => {
        const body = await readJson(req);
        return startExport({ ...body, output: { ...body.output, dir: expandHome(String(body.output?.dir || '')) } });
    }],
    ['GET', /^\/api\/export\/([\w-]+)$/, async (req, res, [, id]) => getJob(id) ?? notFound()],
    // Only finished exports can be revealed, so the page can't open arbitrary paths.
    ['POST', /^\/api\/export\/([\w-]+)\/reveal$/, async (req, res, [, id]) => {
        const job = getJob(id);
        if (job?.state !== 'done') notFound();
        await fs.access(job.output);
        const [cmd, ...args] = {
            darwin: ['open', '-R', job.output],
            win32: ['explorer', `/select,${job.output}`],
        }[process.platform] ?? ['xdg-open', path.dirname(job.output)];
        spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
        return { ok: true };
    }],
    ['PUT', /^\/api\/settings\/bunny$/, async (req) => saveBunnySettings(await readJson(req))],
    ['GET', /^\/api\/uploads$/, async () => listUploads()],
    // Uploads take a finished export's ID, so the page can't send arbitrary files.
    ['POST', /^\/api\/uploads$/, async (req) => {
        const { exportId, title } = await readJson(req);
        const job = getJob(exportId);
        if (job?.state !== 'done') notFound();
        return startUpload({ file: job.output, title });
    }],
    ['POST', /^\/api\/uploads\/([\w-]+)\/cancel$/, async (req, res, [, id]) => {
        cancelUpload(id);
        return { ok: true };
    }],
    ['DELETE', /^\/api\/uploads\/([\w-]+)$/, async (req, res, [, id]) => {
        dismissUpload(id);
        return { ok: true };
    }],
    ['POST', /^\/api\/export\/([\w-]+)\/cancel$/, async (req, res, [, id]) => {
        cancelJob(id);
        return { ok: true };
    }],

    ['GET', /^\/api\/projects$/, async () => {
        await fs.mkdir(PROJECTS, { recursive: true });
        const names = (await fs.readdir(PROJECTS)).filter((name) => name.endsWith('.json'));
        const projects = await Promise.all(names.map(async (name) => ({
            name: name.slice(0, -5),
            modified: (await fs.stat(path.join(PROJECTS, name))).mtimeMs,
        })));
        return projects.sort((a, b) => b.modified - a.modified);
    }],
    ['GET', /^\/api\/projects\/(.+)$/, async (req, res, [, name]) => JSON.parse(await fs.readFile(jsonFile(PROJECTS, decodeURIComponent(name)), 'utf8'))],
    ['PUT', /^\/api\/projects\/(.+)$/, async (req, res, [, name]) => writeJson(PROJECTS, decodeURIComponent(name), await readJson(req))],
    ['DELETE', /^\/api\/projects\/(.+)$/, async (req, res, [, name]) => removeJson(PROJECTS, decodeURIComponent(name))],
    ['POST', /^\/api\/projects\/(.+)\/rename$/, async (req, res, [, name]) => {
        const from = jsonFile(PROJECTS, decodeURIComponent(name));
        const to = jsonFile(PROJECTS, (await readJson(req)).to);
        // On a case-insensitive disk (the macOS default) a case-only rename finds itself.
        const sameFile = from.toLowerCase() === to.toLowerCase();
        if (!sameFile && await fs.access(to).then(() => true, () => false)) {
            throw Object.assign(new Error(`A project called ${path.basename(to, '.json')} already exists`), { status: 409 });
        }
        await fs.rename(from, to);
        return { name: path.basename(to, '.json') };
    }],

    // Presets hold settings shared across projects: crop, default fades, and export options.
    ['GET', /^\/api\/presets$/, async () => {
        await fs.mkdir(PRESETS, { recursive: true });
        const names = (await fs.readdir(PRESETS)).filter((name) => name.endsWith('.json')).sort(naturally);
        return Promise.all(names.map(async (name) => ({
            name: name.slice(0, -5),
            ...JSON.parse(await fs.readFile(path.join(PRESETS, name), 'utf8')),
        })));
    }],
    ['PUT', /^\/api\/presets\/(.+)$/, async (req, res, [, name]) => writeJson(PRESETS, decodeURIComponent(name), await readJson(req))],
    ['DELETE', /^\/api\/presets\/(.+)$/, async (req, res, [, name]) => removeJson(PRESETS, decodeURIComponent(name))],
];

function notFound() {
    throw Object.assign(new Error('Not found'), { status: 404 });
}

function findMedia(id) {
    return getMedia(id) ?? notFound();
}

async function serveStatic(req, res, pathname) {
    const file = path.join(PUBLIC, path.normalize(pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(PUBLIC)) return send(res, 403, 'Forbidden');
    try {
        await sendFile(req, res, file);
    } catch {
        send(res, 404, 'Not found');
    }
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
        if (!url.pathname.startsWith('/api/')) return await serveStatic(req, res, url.pathname);
        for (const [method, pattern, handler] of routes) {
            const match = pattern.exec(url.pathname);
            if (match && req.method === method) {
                const result = await handler(req, res, match, url);
                if (result !== undefined && !res.headersSent) send(res, 200, result);
                return;
            }
        }
        send(res, 404, { error: 'Not found' });
    } catch (error) {
        const status = error.status || (error.code === 'ENOENT' ? 404 : 500);
        if (!res.headersSent) send(res, status, { error: error.message });
        else res.destroy();
    }
});

try {
    tools = await checkTools();
} catch (error) {
    console.error(error.message);
    process.exit(1);
}

server.listen(PORT, HOST, () => {
    console.log(`Video editor running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
});
