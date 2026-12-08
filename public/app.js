// Retake UI. The timeline is a list of clips played back to back; each
// clip is a frame-aligned [in, out) range of a source file plus fade lengths.
// The preview plays the source files (or a proxy) in the browser; exports are
// rendered by the server from the originals.

const $ = (id) => document.getElementById(id);

const PAD = 16; // timeline left/right padding in px
const RULER = 24; // ruler height in px

const state = {
    status: null,
    media: new Map(), // id -> server media info + peaks and thumbnail
    bin: [], // media ids in the clip bin, in order
    clips: [], // { id, mediaId, in, out, fadeIn, fadeOut, fadeAudio }
    selected: null,
    time: 0,
    playing: false,
    zoom: 0,
    project: null,
    exportSettings: {},
    crop: { top: 0, bottom: 0, left: 0, right: 0 }, // fractions of the frame, for every clip
    clipDefaults: { fadeIn: 0, fadeOut: 0, fadeAudio: true }, // fades new clips start with
    cleanup: { lowCut: false, plosives: 'off', breaths: 'off' }, // voice cleanup on export
    cropEditing: false,
    lastPreset: '',
};

const history = { undo: [], redo: [] };

// ---------------------------------------------------------------- helpers

async function api(method, url, body) {
    const res = await fetch(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status });
    return data;
}

function toast(message, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    $('toasts').append(el);
    setTimeout(() => el.remove(), type === 'error' ? 10000 : 5000);
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const uid = () => Math.random().toString(36).slice(2, 10);
const basename = (p) => p.split(/[\\/]/).pop();
const dirname = (p) => p.replace(/[\\/][^\\/]*$/, '') || '/';
const pad2 = (n) => String(n).padStart(2, '0');
const snap = (t, fps) => Math.round(t * fps) / fps;

function fmtDuration(seconds) {
    const s = Math.max(0, Math.round(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h ? `${h}:${pad2(m)}:${pad2(s % 60)}` : `${m}:${pad2(s % 60)}`;
}

function fmtPrecise(seconds) {
    const m = Math.floor(seconds / 60);
    return `${m}:${(seconds - m * 60).toFixed(3).padStart(6, '0')}`;
}

function fmtBytes(n) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
        n /= 1024;
        i++;
    }
    return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}

const fmtFps = (fps) => String(Math.round(fps * 100) / 100);

const mediaOf = (clip) => state.media.get(clip.mediaId);
const fpsOf = (clip) => mediaOf(clip)?.fps || 30;
const durationOf = (clip) => clip.out - clip.in;
const selectedClip = () => state.clips.find((clip) => clip.id === state.selected);
const timelineFps = () => (state.clips.length ? fpsOf(state.clips[0]) : 30);

function totalDuration() {
    return state.clips.reduce((sum, clip) => sum + durationOf(clip), 0);
}

function clipStarts() {
    let t = 0;
    return state.clips.map((clip) => {
        const start = t;
        t += durationOf(clip);
        return start;
    });
}

/** Cut points: 0, the end of each clip. */
function boundaries() {
    let t = 0;
    return [0, ...state.clips.map((clip) => (t += durationOf(clip)))];
}

/** The clip under a timeline time; at a cut, the clip that starts there. */
function locate(time) {
    let start = 0;
    for (let index = 0; index < state.clips.length; index++) {
        const d = durationOf(state.clips[index]);
        if (time < start + d - 1e-9 || index === state.clips.length - 1) {
            return { index, start, offset: clamp(time - start, 0, d) };
        }
        start += d;
    }
    return null;
}

function timecode(t) {
    const fps = timelineFps();
    const whole = Math.floor(t + 1e-6);
    const frames = Math.min(Math.ceil(fps) - 1, Math.floor((t - whole) * fps + 1e-6));
    return `${pad2(Math.floor(whole / 3600))}:${pad2(Math.floor((whole % 3600) / 60))}:${pad2(whole % 60)}:${pad2(Math.max(0, frames))}`;
}

const even = (value) => Math.round(value / 2) * 2;
const NO_CROP = { top: 0, bottom: 0, left: 0, right: 0 };
const NO_CLEANUP = { lowCut: false, plosives: 'off', breaths: 'off' };
const hasCleanup = (c = state.cleanup) => c.lowCut || c.plosives !== 'off' || c.breaths !== 'off';

/** The area of a frame left after cropping. Keep in sync with cropRect in lib/export.js. */
function cropRect(m, crop = state.crop) {
    const x = even(crop.left * m.width);
    const y = even(crop.top * m.height);
    const w = Math.max(16, m.width - x - even(crop.right * m.width));
    const h = Math.max(16, m.height - y - even(crop.bottom * m.height));
    return { x, y, w: w - (w % 2), h: h - (h % 2) };
}

const hasCrop = (crop = state.crop) => Object.values(crop).some((v) => v > 0);

/** The end of the last whole frame of a file. */
const maxOut = (m) => Math.max(1 / m.fps, Math.floor(m.duration * m.fps + 1e-3) / m.fps);

/** Picture and sound level (0 to 1) at an offset into a clip. */
function fadeGain(clip, offset) {
    const d = durationOf(clip);
    let gain = 1;
    if (clip.fadeIn > 0 && offset < clip.fadeIn) gain = offset / clip.fadeIn;
    if (clip.fadeOut > 0 && offset > d - clip.fadeOut) gain = Math.min(gain, (d - offset) / clip.fadeOut);
    return clamp(gain, 0, 1);
}

function normalizeFades(clip) {
    const d = durationOf(clip);
    clip.fadeIn = clamp(clip.fadeIn || 0, 0, d);
    clip.fadeOut = clamp(clip.fadeOut || 0, 0, d - clip.fadeIn);
}

// ---------------------------------------------------------------- media

const playable = (m) => m && !m.missing && (!m.needsProxy || m.proxy.state === 'ready');
const videoUrl = (m) => `/api/media/${m.id}/video?proxy=${m.proxy.state === 'ready' ? 1 : 0}`;

function addMediaInfo(info) {
    let m = state.media.get(info.id);
    if (m) {
        Object.assign(m, info, { missing: false });
    } else {
        m = { ...info, peaks: null, peakRate: 100, thumb: null };
        state.media.set(m.id, m);
    }
    if (!m.peaks && m.hasAudio) loadWaveform(m);
    if (!m.thumb) {
        m.thumb = new Image();
        m.thumb.onload = requestRender;
        m.thumb.src = `/api/media/${m.id}/thumbnail`;
    }
    if (m.needsProxy && m.proxy.state === 'none') requestProxy(m);
    return m;
}

function missingMedia(file, error) {
    const m = { id: `missing-${uid()}`, path: file, name: basename(file), missing: true, error, duration: 0, fps: 30, proxy: { state: 'none', progress: 0 } };
    state.media.set(m.id, m);
    return m;
}

async function loadWaveform(m) {
    try {
        const data = await api('GET', `/api/media/${m.id}/waveform`);
        const bytes = atob(data.peaks);
        const peaks = new Uint8Array(bytes.length);
        for (let i = 0; i < bytes.length; i++) peaks[i] = bytes.charCodeAt(i);
        m.peaks = peaks;
        m.peakRate = data.rate;
        requestRender();
    } catch (error) {
        console.warn(`Waveform for ${m.name} failed`, error);
    }
}

async function requestProxy(m) {
    try {
        m.proxy = (await api('POST', `/api/media/${m.id}/proxy`)).proxy;
    } catch (error) {
        toast(`Could not prepare a preview of ${m.name}: ${error.message}`, 'error');
    }
    updateBadges();
    updateStage();
}

setInterval(async () => {
    for (const m of state.media.values()) {
        if (m.proxy?.state !== 'running') continue;
        try {
            m.proxy = (await api('GET', `/api/media/${m.id}`)).proxy;
        } catch {
            continue;
        }
        if (m.proxy.state === 'error') toast(`Could not prepare a preview of ${m.name}:\n${m.proxy.error}`, 'error');
        if (m.proxy.state === 'ready') showFrame();
        updateBadges();
        updateStage();
    }
}, 1000);

// ---------------------------------------------------------------- projects

let saveTimer = null;

function saveSoon() {
    clearTimeout(saveTimer);
    $('save-state').textContent = 'Unsaved';
    saveTimer = setTimeout(saveProject, 600);
}

function projectData() {
    return {
        version: 2,
        media: state.bin.map((id) => state.media.get(id).path),
        clips: state.clips.map((clip) => ({
            id: clip.id,
            path: mediaOf(clip).path,
            in: clip.in,
            out: clip.out,
            fadeIn: clip.fadeIn,
            fadeOut: clip.fadeOut,
            fadeAudio: clip.fadeAudio,
        })),
        export: state.exportSettings,
        crop: state.crop,
        cleanup: state.cleanup,
        clipDefaults: state.clipDefaults,
        zoom: state.zoom,
        time: state.time,
    };
}

const projectUrl = (name) => `/api/projects/${encodeURIComponent(name)}`;

async function saveProject() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!state.project) return;
    $('save-state').textContent = 'Saving…';
    try {
        await api('PUT', projectUrl(state.project), projectData());
        $('save-state').textContent = 'Saved';
    } catch (error) {
        $('save-state').textContent = 'Not saved';
        toast(`Could not save the project: ${error.message}`, 'error');
    }
}

async function loadProject(name) {
    if (saveTimer) await saveProject();
    pause();

    let data = {};
    try {
        data = await api('GET', projectUrl(name));
    } catch (error) {
        if (error.status !== 404) toast(`Could not open ${name}: ${error.message}`, 'error');
    }

    const savedClips = data.clips || [];
    const paths = [...new Set([...(data.media || []), ...savedClips.map((clip) => clip.path)])];
    const byPath = new Map();
    if (paths.length) {
        $('stage-message').textContent = `Opening ${paths.length} file${paths.length === 1 ? '' : 's'}…`;
        const result = await api('POST', '/api/media', { paths });
        for (const info of result.media) byPath.set(info.path, addMediaInfo(info));
        for (const { path, error } of result.errors) byPath.set(path, missingMedia(path, error));
        if (result.errors.length) {
            toast(`Some files could not be opened:\n${result.errors.map((e) => `${e.path}: ${e.error}`).join('\n')}`, 'error');
        }
    }

    state.project = name;
    localStorage.setItem('ve:project', name);
    state.clips = savedClips.map((clip) => ({
        id: clip.id || uid(),
        mediaId: byPath.get(clip.path).id,
        in: clip.in,
        out: clip.out,
        fadeIn: clip.fadeIn || 0,
        fadeOut: clip.fadeOut || 0,
        fadeAudio: clip.fadeAudio !== false,
    }));
    state.bin = [...new Set([...(data.media || []).map((p) => byPath.get(p).id), ...state.clips.map((clip) => clip.mediaId)])];
    state.exportSettings = { ...data.export };
    // Version 1 always saved the chosen resolution, which would undo a crop by
    // scaling back up; now an empty size means "the clips' own size".
    if ((data.version || 1) < 2) delete state.exportSettings.size;
    state.crop = { ...NO_CROP, ...data.crop };
    state.cleanup = { ...NO_CLEANUP, ...data.cleanup };
    state.clipDefaults = { fadeIn: 0, fadeOut: 0, fadeAudio: true, ...data.clipDefaults };
    state.zoom = data.zoom || 0;
    state.time = clamp(data.time || 0, 0, totalDuration());
    state.selected = null;
    history.undo = [];
    history.redo = [];

    $('zoom').value = state.zoom;
    $('save-state').textContent = '';
    await renderProjects();
    renderBin();
    renderInspector();
    renderCrop();
    renderCleanup();
    updateUndo();
    showFrame();
    requestRender();
}

async function renderProjects() {
    const projects = await api('GET', '/api/projects');
    const names = projects.map((project) => project.name);
    if (state.project && !names.includes(state.project)) names.unshift(state.project);
    const select = $('project-select');
    select.replaceChildren(...names.map((name) => new Option(name, name)));
    select.value = state.project;
}

// ---------------------------------------------------------------- preview

const stage = $('stage');
// The frame is the cropped picture; videos sit inside it, offset by the crop.
const frame = document.createElement('div');
frame.className = 'stage-frame';
const overlay = document.createElement('div');
overlay.className = 'fade-overlay';
const cropMask = document.createElement('div');
cropMask.className = 'crop-mask';
frame.append(overlay, cropMask);
stage.prepend(frame);
new ResizeObserver(() => layoutStage()).observe(stage);

// Two players: one shows the current clip while the other waits at the start
// of the next one, so cuts play without a visible reload.
const players = [0, 1].map(() => {
    const video = document.createElement('video');
    video.preload = 'auto';
    video.playsInline = true;
    video.addEventListener('loadedmetadata', () => applyPendingSeek(video));
    video.addEventListener('seeked', () => applyPendingSeek(video));
    video.addEventListener('error', () => onPlayerError(video));
    frame.prepend(video);
    return video;
});
let active = 0;
let playIndex = -1;
// The browser can't run the voice cleanup filters, so a preview plays audio
// the server rendered alongside the muted picture.
let cleanupPreview = null;

// Scrubbing sends many seeks; only the latest waits while one is in flight.
function applyPendingSeek(video) {
    if (video._target == null) return;
    const t = video._target;
    video._target = null;
    video.currentTime = t;
}

function seekPlayer(video, t) {
    if (video.readyState >= 1 && !video.seeking) video.currentTime = t;
    else video._target = t;
}

function cue(video, clip, sourceTime) {
    const m = mediaOf(clip);
    if (!playable(m)) return false;
    const url = videoUrl(m);
    if (video.dataset.url !== url) {
        video.dataset.url = url;
        video._target = sourceTime;
        video.src = url;
    } else {
        seekPlayer(video, sourceTime);
    }
    video._clipId = clip.id;
    return true;
}

/** A time a quarter frame into the frame shown at `offset`, so rounding never shows its neighbour. */
function frameTime(clip, offset) {
    const fps = fpsOf(clip);
    const o = clamp(offset, 0, durationOf(clip) - 0.5 / fps);
    return (Math.floor((clip.in + o) * fps + 1e-4) + 0.25) / fps;
}

function setActivePlayer(video) {
    players.forEach((p) => p.classList.toggle('active', p === video));
    layoutStage();
}

const playerMedia = (video) => {
    const clip = state.clips.find((c) => c.id === video._clipId);
    return clip && mediaOf(clip);
};

/**
 * Fits the cropped picture in the stage. While the crop is being edited the
 * whole frame shows, with the area outside the crop dimmed.
 */
function layoutStage() {
    const W = stage.clientWidth;
    const H = stage.clientHeight;
    const activeVideo = players.find((p) => p.classList.contains('active'));
    const m = activeVideo && playerMedia(activeVideo);
    const place = (node, x, y, w, h) => Object.assign(node.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
    if (!m?.width) {
        place(frame, 0, 0, W, H);
        cropMask.hidden = true;
        return;
    }
    const full = { x: 0, y: 0, w: m.width, h: m.height };
    const shown = state.cropEditing ? full : cropRect(m);
    const scale = Math.min(W / shown.w, H / shown.h);
    place(frame, (W - shown.w * scale) / 2, (H - shown.h * scale) / 2, shown.w * scale, shown.h * scale);

    for (const video of players) {
        const vm = playerMedia(video) || m;
        const s = scale * (m.width / vm.width);
        const offset = state.cropEditing ? full : cropRect(vm);
        place(video, -offset.x * s, -offset.y * s, vm.width * s, vm.height * s);
    }
    const rect = cropRect(m);
    cropMask.hidden = !state.cropEditing;
    place(cropMask, rect.x * scale, rect.y * scale, rect.w * scale, rect.h * scale);
}

function onPlayerError(video) {
    const id = /\/api\/media\/(\w+)\//.exec(video.dataset.url || '')?.[1];
    const m = id && state.media.get(id);
    video.dataset.url = '';
    if (!m || m.needsProxy) return;
    m.needsProxy = true;
    toast(`This browser cannot play ${m.name}, so a preview copy is being made. Exports still use the original.`);
    requestProxy(m);
    showFrame();
}

function showFrame() {
    if (state.playing) return;
    const loc = locate(state.time);
    const clip = loc && state.clips[loc.index];
    if (clip && cue(players[active], clip, frameTime(clip, loc.offset))) setActivePlayer(players[active]);
    else setActivePlayer(null);
    applyFade();
    updateStage();
    updateTimecode();
}

function applyFade() {
    const loc = locate(state.time);
    if (!loc) {
        overlay.style.opacity = '0';
        return;
    }
    const clip = state.clips[loc.index];
    // While trimming, show the frame itself rather than the faded version.
    const gain = drag?.type?.startsWith('trim') || state.cropEditing ? 1 : fadeGain(clip, loc.offset);
    overlay.style.opacity = String(1 - gain);
    players[active].volume = clip.fadeAudio !== false ? gain : 1;
}

function updateStage() {
    let message = '';
    const loc = locate(state.time);
    if (!loc) {
        message = state.bin.length
            ? 'Drag clips onto the timeline below, or double-click one to append it.'
            : 'Your edit plays here.';
    } else {
        const m = mediaOf(state.clips[loc.index]);
        if (m.missing) message = `File missing\n${m.path}`;
        else if (!playable(m)) {
            message = m.proxy.state === 'error'
                ? `Could not prepare a preview of ${m.name}.`
                : `Preparing a preview of ${m.name}… ${Math.round(m.proxy.progress * 100)}%\nExports always use the original file.`;
        }
    }
    $('stage-message').textContent = message;
}

function updateTimecode() {
    $('timecode').textContent = timecode(state.time);
    $('duration').textContent = timecode(totalDuration());
}

function preloadNext() {
    const next = state.clips[playIndex + 1];
    if (next) cue(players[1 - active], next, frameTime(next, 0));
}

function play() {
    if (state.playing || !state.clips.length) return;
    if (state.time >= totalDuration() - 0.01) state.time = 0;
    const loc = locate(state.time);
    const clip = state.clips[loc.index];
    const video = players[active];
    if (!cue(video, clip, frameTime(clip, loc.offset))) return updateStage();

    state.playing = true;
    playIndex = loc.index;
    setActivePlayer(video);
    video.play().catch(() => {});
    preloadNext();
    updatePlayButton();
    requestAnimationFrame(tick);
}

function pause() {
    if (!state.playing) return;
    state.playing = false;
    players.forEach((p) => p.pause());
    stopCleanupPreview();
    // Land on a whole frame so the picture, timecode, and edits agree.
    const loc = locate(state.time);
    if (loc) {
        const fps = fpsOf(state.clips[loc.index]);
        state.time = loc.start + Math.floor(loc.offset * fps + 1e-6) / fps;
    }
    showFrame();
    updatePlayButton();
    requestRender();
}

const togglePlay = () => (state.playing ? pause() : play());

function updatePlayButton() {
    $('play').classList.toggle('playing', state.playing);
}

function tick() {
    if (!state.playing) return;
    const clip = state.clips[playIndex];
    const video = players[active];
    if (!clip || video._clipId !== clip.id) return pause();

    // Leave half a frame early: one frame too many would show cut material.
    if (video.currentTime >= clip.out - 0.5 / fpsOf(clip) || video.ended) {
        if (playIndex + 1 >= state.clips.length) {
            state.time = totalDuration();
            pause();
            showFrame();
            return;
        }
        advance();
    } else if (!video.seeking && video._target == null) {
        state.time = clipStarts()[playIndex] + clamp(video.currentTime - clip.in, 0, durationOf(clip));
    }
    applyFade();
    updateTimecode();
    followPlayhead();
    requestRender();
    if (cleanupPreview && state.time >= cleanupPreview.end) return pause();
    requestAnimationFrame(tick);
}

function advance() {
    players[active].pause();
    playIndex += 1;
    active = 1 - active;
    const clip = state.clips[playIndex];
    const video = players[active];
    state.time = clipStarts()[playIndex];
    if (video._clipId !== clip.id && !cue(video, clip, frameTime(clip, 0))) {
        pause();
        showFrame();
        return;
    }
    setActivePlayer(video);
    video.play().catch(() => {});
    preloadNext();
}

function seek(t) {
    state.time = clamp(t, 0, totalDuration());
    if (state.playing) {
        pause();
        play();
    } else {
        showFrame();
    }
    requestRender();
}

function stepFrames(n) {
    pause();
    const loc = locate(state.time);
    const fps = loc ? fpsOf(state.clips[loc.index]) : 30;
    seek(Math.round(state.time * fps) / fps + n / fps);
}

function jumpCut(direction) {
    const cuts = boundaries();
    const target = direction > 0
        ? cuts.find((b) => b > state.time + 1e-6)
        : cuts.reverse().find((b) => b < state.time - 1e-6);
    seek(target ?? (direction > 0 ? totalDuration() : 0));
}

// ---------------------------------------------------------------- timeline

const canvas = $('timeline-canvas');
const ctx = canvas.getContext('2d');
const scroller = $('timeline-scroll');
const view = { width: 0, height: 0, pps: 1, contentWidth: 0, videoY: 0, videoH: 0, audioY: 0, audioH: 0 };
const CURSORS = { ruler: 'pointer', trimStart: 'ew-resize', trimEnd: 'ew-resize', fadeIn: 'ew-resize', fadeOut: 'ew-resize', clip: 'grab', empty: 'default' };
const LABEL_H = 20;
// Timeline colours, matching the palette in style.css.
const C = {
    bg: '#16171a',
    lane: '#121315',
    ruler: '#16171a',
    tick: '#2f3137',
    tickText: '#666b75',
    faint: '#5f646d',
    clip: '#1f2738',
    clipMissing: '#3d1f22',
    label: 'rgba(14, 15, 18, 0.86)',
    labelText: '#dfe2e8',
    audio: '#132620',
    wave: '#3ecf8e',
    select: '#f5c451',
    accent: '#e5432d',
};
const FONT = '500 11px ui-sans-serif, system-ui, -apple-system, sans-serif';

let drag = null; // the pointer drag in progress on the timeline
let dropIndex = null; // insertion point while a clip is dragged in from the bin
let hoverClip = null; // id of the clip under the pointer, to show its fade handles

function layout() {
    view.width = canvas.clientWidth;
    view.height = canvas.clientHeight;
    // Keep the scale fixed while dragging, or a fitted timeline would rescale under the pointer.
    if (drag) {
        view.pps = drag.pps;
    } else {
        // An empty timeline shows a minute, so the ruler reads in seconds.
        const fit = Math.max(1e-3, (view.width - PAD * 2) / Math.max(totalDuration(), state.clips.length ? 1 : 60));
        const max = Math.max(fit, 400);
        view.pps = fit * Math.pow(max / fit, state.zoom / 1000);
    }
    const content = Math.ceil(totalDuration() * view.pps + PAD * 2);
    if (content !== view.contentWidth) {
        view.contentWidth = content;
        $('timeline-spacer').style.width = `${content}px`;
    }
    const tracks = view.height - RULER - 14;
    view.videoY = RULER + 6;
    view.videoH = Math.round(tracks * 0.55);
    view.audioY = view.videoY + view.videoH + 4;
    view.audioH = view.height - view.audioY - 4;
}

const xOf = (t) => PAD + t * view.pps - scroller.scrollLeft;
const tOf = (x) => (x + scroller.scrollLeft - PAD) / view.pps;

let renderQueued = false;

function requestRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(render);
}

function render() {
    renderQueued = false;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    layout();
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, w, h);
    drawRuler();
    drawTracks();
    if (!state.clips.length) {
        ctx.fillStyle = C.faint;
        ctx.font = '12px ui-sans-serif, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('Drag clips here from the bin, or double-click one to append it', w / 2, view.videoY + view.videoH / 2);
    }
    drawMarker();
    drawPlayhead();
}

function drawRuler() {
    const frame = 1 / timelineFps();
    const steps = [frame, frame * 2, frame * 5, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600].sort((a, b) => a - b);
    const step = steps.find((s) => s * view.pps >= 90) ?? 3600;
    const minor = step / 4;

    ctx.fillStyle = C.ruler;
    ctx.fillRect(0, 0, view.width, RULER);
    ctx.strokeStyle = C.tick;
    ctx.fillStyle = C.tickText;
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.beginPath();
    const end = tOf(view.width);
    for (let i = Math.max(0, Math.floor(tOf(0) / minor)); i * minor <= end; i++) {
        const t = i * minor;
        const x = Math.round(xOf(t)) + 0.5;
        const major = i % 4 === 0;
        ctx.moveTo(x, major ? RULER - 10 : RULER - 5);
        ctx.lineTo(x, RULER);
        if (major) ctx.fillText(step < 1 ? timecode(t).replace(/^00:/, '') : fmtDuration(t), x + 4, 9);
    }
    ctx.moveTo(0, RULER - 0.5);
    ctx.lineTo(view.width, RULER - 0.5);
    ctx.stroke();
}

function fadeHandleX(clip, x0, x1) {
    return [Math.max(x0 + 7, x0 + clip.fadeIn * view.pps), Math.min(x1 - 7, x1 - clip.fadeOut * view.pps)];
}

function drawTracks() {
    const starts = clipStarts();
    const { videoY: vy, videoH: vh, audioY: ay, audioH: ah } = view;
    ctx.fillStyle = C.lane;
    ctx.fillRect(0, vy, view.width, vh);
    ctx.fillRect(0, ay, view.width, ah);

    state.clips.forEach((clip, i) => {
        const m = mediaOf(clip);
        const x0 = xOf(starts[i]);
        const x1 = xOf(starts[i] + durationOf(clip));
        if (x1 < -2 || x0 > view.width + 2) return;
        const w = Math.max(1, x1 - x0 - 2);
        ctx.globalAlpha = drag?.type === 'move' && drag.clipId === clip.id ? 0.45 : 1;

        ctx.save();
        ctx.beginPath();
        ctx.roundRect(x0 + 1, vy, w, vh, 5);
        ctx.fillStyle = m.missing ? C.clipMissing : C.clip;
        ctx.fill();
        ctx.clip();
        if (m.thumb?.complete && m.thumb.naturalWidth) {
            const th = vh - LABEL_H;
            const tw = (th * m.thumb.naturalWidth) / m.thumb.naturalHeight;
            const first = Math.max(x0, x0 + Math.floor(-x0 / tw) * tw);
            for (let x = first; x < Math.min(x1, view.width); x += tw) ctx.drawImage(m.thumb, x, vy + LABEL_H, tw, th);
        }
        ctx.fillStyle = C.label;
        ctx.fillRect(x0, vy, w + 2, LABEL_H);
        // Keep the name between the two fade handles so they never overlap it.
        const [handleIn, handleOut] = fadeHandleX(clip, x0, x1);
        const labelX = Math.max(Math.max(x0, 0) + 8, handleIn + 10);
        ctx.save();
        ctx.beginPath();
        ctx.rect(labelX, vy, Math.max(0, handleOut - 10 - labelX), LABEL_H);
        ctx.clip();
        ctx.fillStyle = C.labelText;
        ctx.font = FONT;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(m.missing ? `Missing: ${m.name}` : m.name, labelX, vy + LABEL_H / 2 + 0.5);
        ctx.restore();
        drawFades(clip, x0, x1, vy + LABEL_H, vh - LABEL_H);
        ctx.restore();

        ctx.save();
        ctx.beginPath();
        ctx.roundRect(x0 + 1, ay, w, ah, 5);
        ctx.fillStyle = C.audio;
        ctx.fill();
        ctx.clip();
        drawWave(clip, m, x0, x1, ay, ah);
        ctx.restore();

        if (clip.id === state.selected) {
            ctx.strokeStyle = C.select;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.roundRect(x0 + 2, vy + 1, w - 2, vh - 2, 5);
            ctx.roundRect(x0 + 2, ay + 1, w - 2, ah - 2, 5);
            ctx.stroke();
            ctx.lineWidth = 1;
        }
        if (x1 - x0 > 30 && !m.missing) {
            const active = clip.id === state.selected || clip.id === hoverClip;
            const handles = fadeHandleX(clip, x0, x1).filter((_, i) => active || (i ? clip.fadeOut : clip.fadeIn) > 0);
            for (const x of handles) {
                ctx.beginPath();
                ctx.arc(x, vy + LABEL_H / 2, 4, 0, Math.PI * 2);
                ctx.fillStyle = '#fff';
                ctx.fill();
                ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
                ctx.stroke();
            }
        }
        ctx.globalAlpha = 1;
    });
}

/** Shades the faded part of a clip with the fade line drawn across it. */
function drawFades(clip, x0, x1, y, h) {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    for (const [edge, length, dir] of [[x0, clip.fadeIn, 1], [x1, clip.fadeOut, -1]]) {
        if (!(length > 0)) continue;
        const x = edge + dir * length * view.pps;
        ctx.beginPath();
        ctx.moveTo(edge, y);
        ctx.lineTo(x, y);
        ctx.lineTo(edge, y + h);
        ctx.closePath();
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(edge, y + h);
        ctx.lineTo(x, y);
        ctx.stroke();
    }
}

function drawWave(clip, m, x0, x1, y, h) {
    if (!m.peaks) {
        if (!m.missing && !m.hasAudio) {
            ctx.fillStyle = C.faint;
            ctx.font = FONT;
            ctx.fillText('No audio', Math.max(x0, 0) + 8, y + h / 2);
        }
        return;
    }
    const mid = y + h / 2;
    const fadeAudio = clip.fadeAudio !== false;
    ctx.fillStyle = C.wave;
    for (let x = Math.max(Math.floor(x0), 0); x < Math.min(x1, view.width); x++) {
        const t0 = (x - x0) / view.pps;
        const t1 = (x + 1 - x0) / view.pps;
        const a = Math.floor((clip.in + t0) * m.peakRate);
        const b = Math.min(m.peaks.length, Math.max(a + 1, Math.ceil((clip.in + t1) * m.peakRate)));
        let peak = 0;
        for (let i = Math.max(0, a); i < b; i++) peak = Math.max(peak, m.peaks[i]);
        let level = peak / 255;
        if (fadeAudio) level *= fadeGain(clip, (t0 + t1) / 2);
        const half = Math.max(0.5, level * (h / 2 - 3));
        ctx.fillRect(x, mid - half, 1, half * 2);
    }
}

function drawMarker() {
    const index = drag?.type === 'move' ? drag.insert : dropIndex;
    if (index == null) return;
    const x = Math.round(xOf(boundaries()[index]));
    ctx.fillStyle = C.select;
    ctx.fillRect(x - 1, view.videoY - 3, 3, view.audioY + view.audioH - view.videoY + 6);
}

function drawPlayhead() {
    const x = Math.round(xOf(state.time)) + 0.5;
    ctx.strokeStyle = C.accent;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, view.height);
    ctx.stroke();
    ctx.fillStyle = C.accent;
    ctx.beginPath();
    ctx.moveTo(x - 6, 0);
    ctx.lineTo(x + 6, 0);
    ctx.lineTo(x + 6, 8);
    ctx.lineTo(x, 14);
    ctx.lineTo(x - 6, 8);
    ctx.closePath();
    ctx.fill();
}

function hit(x, y) {
    if (y < RULER) return { type: 'ruler' };
    const inVideo = y >= view.videoY && y < view.videoY + view.videoH;
    const inAudio = y >= view.audioY && y < view.audioY + view.audioH;
    if (!inVideo && !inAudio) return { type: 'empty' };

    const starts = clipStarts();
    const edges = state.clips.map((clip, i) => [xOf(starts[i]), xOf(starts[i] + durationOf(clip))]);
    if (inVideo && y < view.videoY + LABEL_H) {
        for (const [i, [x0, x1]] of edges.entries()) {
            if (x1 - x0 <= 30 || mediaOf(state.clips[i]).missing) continue;
            const [a, b] = fadeHandleX(state.clips[i], x0, x1);
            if (Math.abs(x - a) <= 7) return { type: 'fadeIn', index: i };
            if (Math.abs(x - b) <= 7) return { type: 'fadeOut', index: i };
        }
    }
    for (const [i, [x0, x1]] of edges.entries()) {
        if (mediaOf(state.clips[i]).missing) continue;
        if (x >= x1 - 5 && x <= x1 + (i === edges.length - 1 ? 6 : 0)) return { type: 'trimEnd', index: i };
        if (x >= x0 && x <= x0 + 5) return { type: 'trimStart', index: i };
    }
    for (const [i, [x0, x1]] of edges.entries()) {
        if (x >= x0 && x < x1) return { type: 'clip', index: i };
    }
    return { type: 'empty' };
}

function localPoint(e) {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

/** Moves the playhead to the frame under x. */
function scrubTo(x) {
    const loc = locate(clamp(tOf(x), 0, totalDuration()));
    if (!loc) return;
    const fps = fpsOf(state.clips[loc.index]);
    state.time = loc.start + Math.floor(loc.offset * fps + 1e-6) / fps;
    showFrame();
    requestRender();
}

function insertionIndex(t) {
    const starts = clipStarts();
    let index = 0;
    state.clips.forEach((clip, i) => {
        if (starts[i] + durationOf(clip) / 2 < t) index = i + 1;
    });
    return index;
}

/** Shows the frame being trimmed to: the new first frame, or the new last frame. */
function previewTrim(clip) {
    state.time = drag.type === 'trimStart' ? drag.start : drag.start + durationOf(clip) - 1 / fpsOf(clip);
    showFrame();
    renderInspector();
}

canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const { x, y } = localPoint(e);
    const target = hit(x, y);
    canvas.setPointerCapture(e.pointerId);
    pause();
    drag = { type: target.type, startX: x, pps: view.pps, before: snapshot() };

    if (target.index == null) {
        drag.type = 'scrub';
        if (target.type === 'empty' && state.selected) {
            state.selected = null;
            renderInspector();
        }
        scrubTo(x);
        return;
    }
    const clip = state.clips[target.index];
    Object.assign(drag, { clipId: clip.id, orig: { ...clip }, start: clipStarts()[target.index] });
    state.selected = clip.id;
    renderInspector();
    if (target.type === 'clip') scrubTo(x);
    if (target.type === 'trimStart' || target.type === 'trimEnd') previewTrim(clip);
    requestRender();
});

canvas.addEventListener('pointerleave', () => {
    hoverClip = null;
    requestRender();
});

canvas.addEventListener('pointermove', (e) => {
    const { x, y } = localPoint(e);
    if (!drag) {
        const target = hit(x, y);
        canvas.style.cursor = CURSORS[target.type];
        const hovered = target.index == null ? null : state.clips[target.index].id;
        if (hovered !== hoverClip) {
            hoverClip = hovered;
            requestRender();
        }
        return;
    }
    const dx = x - drag.startX;
    const clip = state.clips.find((c) => c.id === drag.clipId);
    const fps = clip ? fpsOf(clip) : 30;

    switch (drag.type) {
        case 'scrub':
            scrubTo(x);
            break;
        case 'clip':
            if (Math.abs(dx) <= 4) break;
            drag.type = 'move';
            canvas.style.cursor = 'grabbing';
        // falls through
        case 'move':
            drag.insert = insertionIndex(tOf(x));
            break;
        case 'trimStart':
            clip.in = clamp(snap(drag.orig.in + dx / drag.pps, fps), 0, drag.orig.out - 1 / fps);
            normalizeFades(clip);
            previewTrim(clip);
            break;
        case 'trimEnd':
            clip.out = clamp(snap(drag.orig.out + dx / drag.pps, fps), drag.orig.in + 1 / fps, maxOut(mediaOf(clip)));
            normalizeFades(clip);
            previewTrim(clip);
            break;
        case 'fadeIn':
            clip.fadeIn = clamp(snap((x - xOf(drag.start)) / drag.pps, fps), 0, durationOf(clip) - clip.fadeOut);
            renderInspector();
            break;
        case 'fadeOut':
            clip.fadeOut = clamp(snap((xOf(drag.start + durationOf(clip)) - x) / drag.pps, fps), 0, durationOf(clip) - clip.fadeIn);
            renderInspector();
            break;
    }
    requestRender();
});

function finishDrag() {
    if (!drag) return;
    const done = drag;
    if (done.type === 'move' && done.insert != null) {
        const from = state.clips.findIndex((c) => c.id === done.clipId);
        const to = done.insert > from ? done.insert - 1 : done.insert;
        if (to !== from) {
            const [clip] = state.clips.splice(from, 1);
            state.clips.splice(to, 0, clip);
            state.time = clipStarts()[to];
        }
    }
    drag = null;
    canvas.style.cursor = 'default';
    if (snapshot() !== done.before) {
        history.undo.push(done.before);
        history.redo = [];
        lastEdit.key = null;
        afterEdit();
    } else {
        showFrame();
        requestRender();
    }
}

canvas.addEventListener('pointerup', finishDrag);
canvas.addEventListener('pointercancel', finishDrag);

canvas.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes('application/x-ve-media')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    dropIndex = insertionIndex(tOf(localPoint(e).x));
    requestRender();
});
canvas.addEventListener('dragleave', () => {
    dropIndex = null;
    requestRender();
});
canvas.addEventListener('drop', (e) => {
    e.preventDefault();
    const m = state.media.get(e.dataTransfer.getData('application/x-ve-media'));
    const index = dropIndex ?? state.clips.length;
    dropIndex = null;
    if (!m || m.missing) return requestRender();
    edit(() => {
        const clip = newClip(m);
        state.clips.splice(index, 0, clip);
        state.selected = clip.id;
        state.time = clipStarts()[index];
    });
});

canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) return zoomTo(state.zoom - e.deltaY * 2, localPoint(e).x);
    scroller.scrollLeft += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
}, { passive: false });

scroller.addEventListener('scroll', requestRender);
new ResizeObserver(requestRender).observe($('timeline-body'));

/** Zooms while keeping the time under anchorX (default: the playhead) in place. */
function zoomTo(zoom, anchorX = xOf(state.time)) {
    const t = tOf(anchorX);
    state.zoom = clamp(Math.round(zoom), 0, 1000);
    $('zoom').value = state.zoom;
    paintRange($('zoom'));
    layout();
    scroller.scrollLeft = PAD + t * view.pps - anchorX;
    requestRender();
    saveSoon();
}

function followPlayhead() {
    const x = xOf(state.time);
    if (x > view.width - PAD || x < 0) scroller.scrollLeft = state.time * view.pps;
}

// ---------------------------------------------------------------- editing

const lastEdit = { key: null, at: 0 };

const snapshot = () => JSON.stringify({ clips: state.clips, bin: state.bin, crop: state.crop, cleanup: state.cleanup });

/** Applies a change with undo. Changes with the same key in quick succession undo together. */
function edit(fn, key = null) {
    pause();
    const now = Date.now();
    if (!key || key !== lastEdit.key || now - lastEdit.at > 1500) {
        history.undo.push(snapshot());
        if (history.undo.length > 300) history.undo.shift();
        history.redo = [];
    }
    lastEdit.key = key;
    lastEdit.at = now;
    fn();
    afterEdit();
}

function afterEdit() {
    if (!selectedClip()) state.selected = null;
    state.time = clamp(state.time, 0, totalDuration());
    renderBin();
    renderInspector();
    renderCrop();
    renderCleanup();
    updateUndo();
    saveSoon();
    showFrame();
    layoutStage();
    requestRender();
}

function restore(from, to) {
    if (!from.length) return;
    pause();
    to.push(snapshot());
    const data = JSON.parse(from.pop());
    state.clips = data.clips;
    state.bin = data.bin;
    state.crop = data.crop;
    state.cleanup = data.cleanup;
    lastEdit.key = null;
    afterEdit();
}

const undo = () => restore(history.undo, history.redo);
const redo = () => restore(history.redo, history.undo);

function updateUndo() {
    $('undo').disabled = !history.undo.length;
    $('redo').disabled = !history.redo.length;
}

function newClip(m) {
    const clip = { id: uid(), mediaId: m.id, in: 0, out: maxOut(m), ...state.clipDefaults };
    normalizeFades(clip);
    return clip;
}

/** The clip under the playhead and the frame boundary nearest to it. */
function cutPoint() {
    const loc = locate(state.time);
    if (!loc) return null;
    const clip = state.clips[loc.index];
    const fps = fpsOf(clip);
    return { clip, index: loc.index, start: loc.start, fps, at: snap(clip.in + loc.offset, fps) };
}

const atLeastFrame = (length, fps) => length >= 1 / fps - 1e-6;

function split() {
    const p = cutPoint();
    if (!p || !atLeastFrame(p.at - p.clip.in, p.fps) || !atLeastFrame(p.clip.out - p.at, p.fps)) {
        return toast('Move the playhead inside a clip to split it.');
    }
    edit(() => {
        const second = { ...p.clip, id: uid(), in: p.at, fadeIn: 0 };
        p.clip.out = p.at;
        p.clip.fadeOut = 0;
        normalizeFades(p.clip);
        normalizeFades(second);
        state.clips.splice(p.index + 1, 0, second);
        state.selected = second.id;
    });
}

/** Q and W: drop everything in the clip before (or after) the playhead. */
function trimToPlayhead(side) {
    const p = cutPoint();
    if (!p || !atLeastFrame(p.at - p.clip.in, p.fps) || !atLeastFrame(p.clip.out - p.at, p.fps)) {
        return toast('Move the playhead inside a clip to trim it.');
    }
    edit(() => {
        if (side === 'start') {
            p.clip.in = p.at;
            state.time = p.start;
        } else {
            p.clip.out = p.at;
        }
        normalizeFades(p.clip);
        state.selected = p.clip.id;
    });
}

function deleteSelected() {
    const index = state.clips.findIndex((clip) => clip.id === state.selected);
    if (index < 0) return toast('Select a clip on the timeline first.');
    edit(() => {
        state.time = clipStarts()[index];
        state.clips.splice(index, 1);
        state.selected = null;
    });
}

function appendMedia(ids) {
    const media = ids.map((id) => state.media.get(id)).filter((m) => m && !m.missing);
    if (!media.length) return;
    edit(() => {
        for (const m of media) state.clips.push(newClip(m));
    });
}

async function addMedia(paths, append) {
    let result;
    try {
        result = await api('POST', '/api/media', { paths });
    } catch (error) {
        return toast(error.message, 'error');
    }
    if (result.errors.length) {
        toast(`Could not add:\n${result.errors.map((e) => `${basename(e.path)}: ${e.error.trim().split('\n').pop()}`).join('\n')}`, 'error');
    }
    if (!result.media.length) {
        if (!result.errors.length) toast('No videos found there.');
        return;
    }
    const media = result.media.map(addMediaInfo);
    edit(() => {
        for (const m of media) if (!state.bin.includes(m.id)) state.bin.push(m.id);
        if (append) for (const m of media) state.clips.push(newClip(m));
    });
    toast(`Added ${media.length} clip${media.length === 1 ? '' : 's'}${append ? ' to the timeline' : ''}.`);
}

// ---------------------------------------------------------------- bin

function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** An icon from the sprite in index.html. */
function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'i');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
}

/** Fills a range input's track up to its value. */
function paintRange(input) {
    const min = Number(input.min) || 0;
    const max = Number(input.max) || 100;
    input.style.setProperty('--fill', `${((Number(input.value) - min) / (max - min || 1)) * 100}%`);
}

document.addEventListener('input', (e) => {
    if (e.target.type === 'range') paintRange(e.target);
});

function renderBin() {
    $('media-list').replaceChildren(...state.bin.map((id) => binItem(state.media.get(id))));
    $('media-list').hidden = !state.bin.length;
    $('media-empty').hidden = state.bin.length > 0;
    $('append-all').disabled = !state.bin.length;
}

function binItem(m) {
    const thumb = m.missing ? el('div', { className: 'thumb' }) : el('img', { src: `/api/media/${m.id}/thumbnail`, alt: '', draggable: false });
    const meta = m.missing ? 'File missing' : `${fmtDuration(m.duration)} · ${m.width}×${m.height} · ${fmtFps(m.fps)} fps`;
    const info = el('div', {},
        el('div', { className: 'name', textContent: m.name, title: m.path }),
        el('div', { className: 'meta', textContent: meta }),
        el('div', { className: 'badge' }));
    info.style.minWidth = '0';

    const add = el('button', { className: 'btn-icon ghost', title: 'Append to timeline' }, icon('plus'));
    add.onclick = (e) => {
        e.stopPropagation();
        appendMedia([m.id]);
    };
    const remove = el('button', { className: 'btn-icon ghost', title: 'Remove from clips' }, icon('x'));
    remove.onclick = (e) => {
        e.stopPropagation();
        const uses = state.clips.filter((clip) => clip.mediaId === m.id).length;
        if (uses && !confirm(`${m.name} is on the timeline ${uses === 1 ? 'once' : `${uses} times`}. Remove it from the timeline too?`)) return;
        edit(() => {
            state.bin = state.bin.filter((id) => id !== m.id);
            state.clips = state.clips.filter((clip) => clip.mediaId !== m.id);
        });
    };

    const li = el('li', { className: 'media-item', draggable: !m.missing, title: 'Drag onto the timeline, or double-click to append' },
        thumb, info, el('div', { className: 'actions' }, add, remove));
    li.dataset.id = m.id;
    li.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('application/x-ve-media', m.id);
        e.dataTransfer.effectAllowed = 'copy';
    });
    li.addEventListener('dblclick', () => appendMedia([m.id]));
    updateBadge(li, m);
    return li;
}

function updateBadge(li, m) {
    const badge = li.querySelector('.badge');
    let text = '';
    if (m.missing) text = m.error || 'File missing';
    else if (m.proxy.state === 'running') text = `Preparing preview… ${Math.round(m.proxy.progress * 100)}%`;
    else if (m.proxy.state === 'error') text = 'Preview failed';
    else if (!m.hasAudio) text = 'No audio';
    badge.textContent = text;
    badge.classList.toggle('error', Boolean(m.missing || m.proxy.state === 'error'));
}

function updateBadges() {
    for (const li of $('media-list').children) {
        const m = state.media.get(li.dataset.id);
        if (m) updateBadge(li, m);
    }
}

// ---------------------------------------------------------------- inspector

function renderInspector() {
    const clip = selectedClip();
    $('inspector').hidden = !clip;
    $('inspector-empty').hidden = Boolean(clip);
    paintRange($('zoom'));
    if (!clip) return;

    const m = mediaOf(clip);
    const d = durationOf(clip);
    $('clip-source').textContent = m.name;
    $('clip-source').title = m.path;
    $('clip-in').textContent = fmtPrecise(clip.in);
    $('clip-out').textContent = fmtPrecise(clip.out);
    $('clip-length').textContent = fmtPrecise(d);
    for (const [key, id] of [['fadeIn', 'fade-in'], ['fadeOut', 'fade-out']]) {
        const range = $(`${id}-range`);
        range.max = String(Math.min(5, Math.max(0.05, d)));
        range.value = String(clip[key]);
        if (document.activeElement !== $(id)) $(id).value = String(Math.round(clip[key] * 100) / 100);
        paintRange(range);
    }
    $('fade-audio').checked = clip.fadeAudio !== false;
}

function setFade(key, value) {
    const clip = selectedClip();
    const seconds = Number(value);
    if (!clip || !Number.isFinite(seconds)) return;
    edit(() => {
        const other = key === 'fadeIn' ? clip.fadeOut : clip.fadeIn;
        clip[key] = clamp(seconds, 0, durationOf(clip) - other);
    }, `${clip.id}:${key}`);
}

for (const [key, id] of [['fadeIn', 'fade-in'], ['fadeOut', 'fade-out']]) {
    $(id).addEventListener('input', (e) => setFade(key, e.target.value));
    $(id).addEventListener('change', renderInspector);
    $(`${id}-range`).addEventListener('input', (e) => setFade(key, e.target.value));
}

$('fade-audio').addEventListener('change', (e) => {
    const clip = selectedClip();
    if (clip) edit(() => { clip.fadeAudio = e.target.checked; });
});

$('fades-all').addEventListener('click', () => {
    const clip = selectedClip();
    if (!clip) return;
    applyFades({ fadeIn: clip.fadeIn, fadeOut: clip.fadeOut, fadeAudio: clip.fadeAudio });
    toast(`Every clip, and clips you add later, now fades in over ${clip.fadeIn.toFixed(2)} s and out over ${clip.fadeOut.toFixed(2)} s.`);
});

/** Sets the fades of every clip and of clips added later. */
function setAllFades(fades) {
    state.clipDefaults = { ...fades };
    for (const clip of state.clips) {
        Object.assign(clip, fades);
        normalizeFades(clip);
    }
}

const applyFades = (fades) => edit(() => setAllFades(fades));

// ---------------------------------------------------------------- crop

const CROP_SIDES = ['top', 'bottom', 'left', 'right'];

/** The clip whose pixels the crop fields count in: the first on the timeline. */
function cropReference() {
    const m = state.clips.length ? mediaOf(state.clips[0]) : state.media.get(state.bin[0]);
    return m && !m.missing ? m : null;
}

function renderCrop() {
    const m = cropReference();
    for (const side of CROP_SIDES) {
        const input = $(`crop-${side}`);
        input.disabled = !m;
        if (!m || document.activeElement === input) continue;
        const size = side === 'top' || side === 'bottom' ? m.height : m.width;
        input.value = String(even(state.crop[side] * size));
    }
    $('crop-reset').disabled = !hasCrop();
    $('tab-crop').classList.toggle('on', hasCrop());
    if (!m) {
        $('crop-size').textContent = 'Add clips to crop them.';
        return;
    }
    const rect = cropRect(m);
    $('crop-size').textContent = hasCrop() ? `${m.width}×${m.height} → ${rect.w}×${rect.h}` : `${m.width}×${m.height}, not cropped`;
}

for (const side of CROP_SIDES) {
    $(`crop-${side}`).addEventListener('input', (e) => {
        const m = cropReference();
        const px = Number(e.target.value);
        if (!m || !Number.isFinite(px)) return;
        const vertical = side === 'top' || side === 'bottom';
        const size = vertical ? m.height : m.width;
        const opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }[side];
        // Always leave at least a tenth of the frame.
        const max = Math.max(0, 0.9 - state.crop[opposite]);
        edit(() => {
            state.crop = { ...state.crop, [side]: clamp(px / size, 0, max) };
        }, `crop:${side}`);
    });
    $(`crop-${side}`).addEventListener('change', renderCrop);
}

$('crop-section').addEventListener('focusin', () => {
    pause();
    state.cropEditing = true;
    layoutStage();
    applyFade();
});
$('crop-section').addEventListener('focusout', (e) => {
    if ($('crop-section').contains(e.relatedTarget)) return;
    state.cropEditing = false;
    layoutStage();
    applyFade();
});
$('crop-reset').addEventListener('click', () => edit(() => {
    state.crop = { ...NO_CROP };
}));

// ---------------------------------------------------------------- voice cleanup

function renderCleanup() {
    $('cleanup-lowcut').checked = state.cleanup.lowCut;
    $('cleanup-plosives').value = state.cleanup.plosives;
    $('cleanup-breaths').value = state.cleanup.breaths;
    $('cleanup-preview').disabled = !hasCleanup() || Boolean(cleanupPreview?.loading);
    $('tab-audio').classList.toggle('on', hasCleanup());
}

const setCleanup = (change) => edit(() => {
    state.cleanup = { ...state.cleanup, ...change };
});
$('cleanup-lowcut').addEventListener('change', (e) => setCleanup({ lowCut: e.target.checked }));
$('cleanup-plosives').addEventListener('change', (e) => setCleanup({ plosives: e.target.value }));
$('cleanup-breaths').addEventListener('change', (e) => setCleanup({ breaths: e.target.value }));

function stopCleanupPreview() {
    if (!cleanupPreview?.audio) return;
    cleanupPreview.audio.pause();
    URL.revokeObjectURL(cleanupPreview.audio.src);
    players.forEach((p) => { p.muted = false; });
    cleanupPreview = null;
}

async function previewCleanup() {
    pause();
    const loc = locate(state.time);
    if (!loc) return toast('Add clips to the timeline first.');
    const clip = state.clips[loc.index];
    const m = mediaOf(clip);
    if (!m.hasAudio) return toast(`${m.name} has no audio.`);
    const start = clip.in + loc.offset;
    const duration = Math.min(5, clip.out - start);
    if (duration < 0.25) return toast('Move the playhead back from the end of the clip.');

    cleanupPreview = { loading: true };
    $('cleanup-preview').textContent = 'Rendering…';
    renderCleanup();
    let audio;
    try {
        const query = new URLSearchParams({ start, duration, cleanup: JSON.stringify(state.cleanup) });
        const res = await fetch(`/api/media/${m.id}/cleanup-preview?${query}`);
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
        audio = new Audio(URL.createObjectURL(await res.blob()));
        await new Promise((resolve, reject) => {
            audio.oncanplaythrough = resolve;
            audio.onerror = () => reject(new Error('The browser could not play the preview'));
        });
    } catch (error) {
        toast(`Could not preview the cleanup: ${error.message}`, 'error');
        cleanupPreview = null;
        return;
    } finally {
        $('cleanup-preview').textContent = 'Preview 5 s';
    }
    players.forEach((p) => { p.muted = true; });
    cleanupPreview = { audio, end: loc.start + loc.offset + duration - 0.02 };
    renderCleanup();
    play();
    if (!state.playing) return stopCleanupPreview();
    audio.play().catch(() => {});
}

$('cleanup-preview').addEventListener('click', previewCleanup);

// ---------------------------------------------------------------- presets

let presets = [];

async function renderPresets() {
    try {
        presets = await api('GET', '/api/presets');
    } catch (error) {
        toast(`Could not load presets: ${error.message}`, 'error');
    }
    const select = $('preset-select');
    const groups = [new Option('Presets…', '')];
    if (presets.length) {
        const apply = document.createElement('optgroup');
        apply.label = 'Apply to this project';
        apply.append(...presets.map((p) => new Option(p.name, `apply:${p.name}`)));
        groups.push(apply);
    }
    const manage = document.createElement('optgroup');
    manage.label = 'Manage';
    manage.append(new Option('Save current settings as a preset…', 'save'));
    manage.append(...presets.map((p) => new Option(`Delete “${p.name}”`, `delete:${p.name}`)));
    groups.push(manage);
    select.replaceChildren(...groups);
    select.value = '';
}

function describePreset(preset) {
    const parts = [];
    const crop = { ...NO_CROP, ...preset.crop };
    const m = cropReference();
    if (hasCrop(crop)) {
        const px = (side) => (m ? `${even(crop[side] * (side === 'top' || side === 'bottom' ? m.height : m.width))} px` : `${Math.round(crop[side] * 1000) / 10}%`);
        parts.push(`crop ${CROP_SIDES.filter((side) => crop[side] > 0).map((side) => `${side} ${px(side)}`).join(', ')}`);
    } else {
        parts.push('no crop');
    }
    const cleanup = { ...NO_CLEANUP, ...preset.cleanup };
    if (hasCleanup(cleanup)) {
        const parts2 = [];
        if (cleanup.lowCut) parts2.push('low cut');
        if (cleanup.plosives !== 'off') parts2.push(`${cleanup.plosives} plosives`);
        if (cleanup.breaths !== 'off') parts2.push(`${cleanup.breaths} breaths`);
        parts.push(`cleanup: ${parts2.join(', ')}`);
    }
    const fades = preset.clipDefaults || {};
    parts.push(fades.fadeIn || fades.fadeOut ? `fades ${fades.fadeIn || 0} s in, ${fades.fadeOut || 0} s out` : 'no fades');
    const ex = preset.export || {};
    if (ex.format) parts.push(`${ex.format === 'prores' ? 'ProRes' : 'lossless H.264'} ${(ex.container || 'mov').toUpperCase()}`);
    if (ex.upload) parts.push('upload to Bunny Stream');
    return parts.join(' · ');
}

async function savePreset() {
    const name = prompt('Preset name (an existing name is replaced)', state.lastPreset || '')?.trim();
    if (!name) return;
    // Folder, file name, resolution, and frame rate depend on the project's
    // recordings, so they stay per project; format, file type, and the Bunny
    // upload choice are shared.
    const { format, container, upload } = state.exportSettings;
    const exportSettings = Object.fromEntries(Object.entries({ format, container, upload }).filter(([, v]) => v !== undefined && v !== ''));
    const preset = { crop: state.crop, cleanup: state.cleanup, clipDefaults: state.clipDefaults, export: exportSettings };
    try {
        await api('PUT', `/api/presets/${encodeURIComponent(name)}`, preset);
    } catch (error) {
        return toast(`Could not save the preset: ${error.message}`, 'error');
    }
    state.lastPreset = name;
    toast(`Saved preset “${name}”: ${describePreset(preset)}.`);
    await renderPresets();
}

function applyPreset(name) {
    const preset = presets.find((p) => p.name === name);
    if (!preset) return;
    state.lastPreset = name;
    state.exportSettings = { ...state.exportSettings, ...preset.export };
    edit(() => {
        setAllFades({ fadeIn: 0, fadeOut: 0, fadeAudio: true, ...preset.clipDefaults });
        state.crop = { ...NO_CROP, ...preset.crop };
        state.cleanup = { ...NO_CLEANUP, ...preset.cleanup };
    });
    toast(`Applied “${name}”: ${describePreset(preset)}.`);
}

async function deletePreset(name) {
    if (!confirm(`Delete the preset “${name}”? Projects keep their settings.`)) return;
    try {
        await api('DELETE', `/api/presets/${encodeURIComponent(name)}`);
    } catch (error) {
        toast(`Could not delete the preset: ${error.message}`, 'error');
    }
    await renderPresets();
}

$('preset-select').addEventListener('change', (e) => {
    const value = e.target.value;
    e.target.value = '';
    e.target.blur();
    const [action, ...rest] = value.split(':');
    const name = rest.join(':');
    if (action === 'save') savePreset();
    if (action === 'apply') applyPreset(name);
    if (action === 'delete') deletePreset(name);
});

// ---------------------------------------------------------------- file browser

const browser = { mode: 'media', dir: '', parent: null, items: [], selected: new Set(), last: null };

async function openBrowser(mode) {
    browser.mode = mode;
    const media = mode === 'media';
    $('browser-title').textContent = media ? 'Add clips' : 'Choose export folder';
    $('browser-append-row').hidden = !media;
    $('browser-folder').hidden = !media;
    const start = media ? localStorage.getItem('ve:browse') : $('export-dir').value;
    if (!(await browse(start || state.status.home, true))) await browse(state.status.home);
    $('browser').showModal();
}

async function browse(dir, quiet = false) {
    try {
        const data = await api('GET', `/api/browse?dir=${encodeURIComponent(dir)}`);
        Object.assign(browser, data, { selected: new Set(), last: null });
        if (browser.mode === 'media') localStorage.setItem('ve:browse', data.dir);
        renderBrowser();
        $('browser-list').scrollTop = 0;
        return true;
    } catch (error) {
        if (!quiet) toast(`Cannot open ${dir}: ${error.message}`, 'error');
        return false;
    }
}

function renderBrowser() {
    const media = browser.mode === 'media';
    $('browser-path').value = browser.dir;
    $('browser-up').disabled = !browser.parent;
    const videos = browser.items.filter((item) => item.type === 'video');

    const rows = browser.items.map((item, index) => {
        const isVideo = item.type === 'video';
        const disabled = isVideo && !media;
        const li = el('li', {},
            el('span', { className: 'kind' }, icon(isVideo ? 'film' : 'folder')),
            el('span', { className: 'ellipsis', textContent: isVideo ? item.name : `${item.name}/` }));
        li.classList.toggle('selected', browser.selected.has(item.path));
        li.classList.toggle('disabled', disabled);
        if (disabled) return li;
        if (!isVideo) {
            li.onclick = () => browse(item.path);
        } else {
            li.onclick = (e) => toggleBrowserItem(index, e.shiftKey);
            li.ondblclick = () => {
                $('browser').close();
                addMedia([item.path], $('browser-append').checked);
            };
        }
        return li;
    });
    if (!rows.length) rows.push(el('li', { className: 'empty-note', textContent: media ? 'No folders or videos here.' : 'No folders here.' }));
    $('browser-list').replaceChildren(...rows);

    if (media) {
        const n = browser.selected.size;
        $('browser-count').textContent = n ? `${n} selected` : `${videos.length} video${videos.length === 1 ? '' : 's'} in this folder`;
        $('browser-confirm').textContent = 'Add selected';
        $('browser-confirm').disabled = !n;
        $('browser-folder').disabled = !videos.length;
    } else {
        $('browser-count').textContent = '';
        $('browser-confirm').textContent = 'Choose this folder';
        $('browser-confirm').disabled = false;
    }
}

function toggleBrowserItem(index, range) {
    const items = browser.items;
    if (range && browser.last != null) {
        const [a, b] = [Math.min(browser.last, index), Math.max(browser.last, index)];
        for (let i = a; i <= b; i++) if (items[i].type === 'video') browser.selected.add(items[i].path);
    } else if (browser.selected.has(items[index].path)) {
        browser.selected.delete(items[index].path);
    } else {
        browser.selected.add(items[index].path);
    }
    browser.last = index;
    renderBrowser();
}

$('browser-up').addEventListener('click', () => browser.parent && browse(browser.parent));
$('browser-path').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    browse(e.target.value.trim());
});
$('browser-folder').addEventListener('click', () => {
    $('browser').close();
    addMedia([browser.dir], $('browser-append').checked);
});
$('browser-confirm').addEventListener('click', () => {
    $('browser').close();
    if (browser.mode === 'media') {
        // Keep the folder's order, not the order they were clicked in.
        const paths = browser.items.filter((item) => browser.selected.has(item.path)).map((item) => item.path);
        addMedia(paths, $('browser-append').checked);
    } else {
        $('export-dir').value = browser.dir;
    }
});

// ---------------------------------------------------------------- export

let exportJob = null;
const STANDARD_SIZES = [[3840, 2160], [2560, 1440], [1920, 1080], [1280, 720]];
const STANDARD_RATES = ['24000/1001', '24/1', '25/1', '30000/1001', '30/1', '50/1', '60000/1001', '60/1'];

function rateValue(rate) {
    const [num, den = 1] = rate.split('/').map(Number);
    return num / den;
}

function fillSelect(select, options, value) {
    select.replaceChildren(...[...options].map(([key, label]) => new Option(label, key)));
    select.value = value;
}

function showExportForm(form) {
    $('export-form').hidden = !form;
    $('export-progress').hidden = form;
    $('export-start').textContent = form ? 'Export' : 'New export';
    $('export-start').hidden = !form && exportJob?.state === 'running';
    $('export-cancel').hidden = form || exportJob?.state !== 'running';
    $('export-reveal').hidden = form || exportJob?.state !== 'done';
    $('export-upload-now').hidden = form || exportJob?.state !== 'done' || Boolean(exportJob?.uploadId) || !bunnyConfigured();
}

function openExport() {
    if (exportJob?.state === 'running') {
        showExportForm(false);
        renderExport();
        return $('export').showModal();
    }
    if (!state.clips.length) return toast('Add clips to the timeline first.');
    const missing = state.clips.map(mediaOf).find((m) => m.missing);
    if (missing) return toast(`${missing.name} is missing. Restore the file or remove its clips before exporting.`, 'error');
    pause();

    const saved = state.exportSettings;
    const first = mediaOf(state.clips[0]);
    const used = [...new Set(state.clips.map((clip) => clip.mediaId))].map((id) => state.media.get(id));
    const { libx264, prores } = state.status.tools;

    const sizes = new Map();
    const sourceLabel = hasCrop() ? 'cropped' : 'source';
    for (const m of used) {
        const { w, h } = cropRect(m);
        sizes.set(`${w}x${h}`, `${w}×${h} (${sourceLabel})`);
    }
    const sourceSizes = sizes.size;
    for (const [w, h] of STANDARD_SIZES) if (!sizes.has(`${w}x${h}`)) sizes.set(`${w}x${h}`, `${w}×${h} (scaled)`);
    const firstRect = cropRect(first);
    // An empty saved size means "the clips' own size", which follows the crop.
    fillSelect($('export-size'), sizes, saved.size && sizes.has(saved.size) ? saved.size : `${firstRect.w}x${firstRect.h}`);

    const rates = new Map();
    for (const m of used) rates.set(m.fpsRational, `${fmtFps(m.fps)} fps (source)`);
    const sourceRates = rates.size;
    for (const rate of STANDARD_RATES) if (!rates.has(rate)) rates.set(rate, `${fmtFps(rateValue(rate))} fps`);
    fillSelect($('export-fps'), rates, rates.has(saved.fps) ? saved.fps : first.fpsRational);

    $('export-name').value = saved.name || state.project;
    $('export-dir').value = saved.dir || dirname(first.path);
    let format = saved.format || 'lossless';
    if ((format === 'lossless' && !libx264) || (format === 'prores' && !prores)) format = libx264 ? 'lossless' : 'prores';
    document.querySelector(`input[name=format][value=${format}]`).checked = true;

    exportNotes = [];
    if (sourceSizes > 1) exportNotes.push('Clips with a different resolution are scaled to fit, with black bars if the shape differs.');
    if (sourceRates > 1) exportNotes.push('Clips with a different frame rate are converted to the export frame rate.');
    updateContainers(saved.container);

    $('export-upload').checked = Boolean(saved.upload) && bunnyConfigured();
    $('export-upload-title').value = state.project;
    renderBunnyExportOptions();

    showExportForm(true);
    $('export').showModal();
}

let exportNotes = [];

// ProRes only goes in MOV; lossless H.264 goes in either.
function updateContainers(preferred = $('export-container').value) {
    const format = document.querySelector('input[name=format]:checked').value;
    const options = format === 'prores'
        ? [['mov', 'MOV (.mov)']]
        : [['mov', 'MOV (.mov)'], ['mp4', 'MP4 (.mp4)']];
    fillSelect($('export-container'), options, options.some(([key]) => key === preferred) ? preferred : options[0][0]);
    $('export-container').disabled = options.length === 1;
    updateExportNote();
}

function updateExportNote() {
    const audio = $('export-container').value === 'mp4'
        ? 'Audio is exported as lossless ALAC, since MP4 cannot hold uncompressed audio. Your host compresses the upload.'
        : 'Audio is exported as uncompressed 24-bit PCM. Your host compresses the upload.';
    $('export-note').textContent = [audio, ...exportNotes].join(' ');
}

for (const input of document.querySelectorAll('input[name=format]')) input.addEventListener('change', () => updateContainers());
$('export-container').addEventListener('change', updateExportNote);

async function runExport(overwrite = false) {
    const name = $('export-name').value.trim() || state.project;
    const dir = $('export-dir').value.trim();
    if (!dir) return toast('Choose a folder for the export.', 'error');
    const format = document.querySelector('input[name=format]:checked').value;
    const container = $('export-container').value;
    const size = $('export-size').value;
    const fps = $('export-fps').value;
    const [width, height] = size.split('x').map(Number);
    const firstRect = cropRect(mediaOf(state.clips[0]));
    const ownSize = size === `${firstRect.w}x${firstRect.h}`;
    const upload = $('export-upload').checked;
    state.exportSettings = { name, dir, format, container, size: ownSize ? '' : size, fps, upload };
    saveSoon();

    $('export-start').disabled = true;
    try {
        exportJob = await api('POST', '/api/export', {
            clips: state.clips.map((clip) => ({
                mediaId: clip.mediaId, in: clip.in, out: clip.out,
                fadeIn: clip.fadeIn, fadeOut: clip.fadeOut, fadeAudio: clip.fadeAudio,
            })),
            output: {
                name, dir, format, container, width, height, fps, overwrite, crop: state.crop, cleanup: state.cleanup,
                upload: upload ? { title: $('export-upload-title').value.trim() || state.project } : null,
            },
        });
    } catch (error) {
        if (error.status === 409) {
            if (confirm(`${error.message}.\nReplace it?`)) return runExport(true);
        } else {
            toast(`Export failed: ${error.message}`, 'error');
        }
        return;
    } finally {
        $('export-start').disabled = false;
    }
    showExportForm(false);
    renderExport();
    pollExport();
}

async function pollExport() {
    const { id } = exportJob;
    while (exportJob?.id === id && exportJob.state === 'running') {
        await new Promise((resolve) => setTimeout(resolve, 500));
        try {
            exportJob = await api('GET', `/api/export/${id}`);
        } catch (error) {
            exportJob = { ...exportJob, state: 'error', error: error.message, finishedAt: Date.now() };
        }
        renderExport();
    }
    if (exportJob.uploadId) refreshUploads();
    if (!$('export').open && exportJob.uploadError) toast(`The Bunny upload did not start: ${exportJob.uploadError}`, 'error');
    if (!$('export').open && exportJob.state === 'done') toast(`Export finished:\n${exportJob.output}`);
    if (!$('export').open && exportJob.state === 'error') toast(`Export failed:\n${exportJob.error}`, 'error');
}

function renderExport() {
    const job = exportJob;
    const percent = Math.round(job.progress * 100);
    const elapsed = ((job.finishedAt || Date.now()) - job.startedAt) / 1000;
    let text;
    if (job.state === 'running') {
        const eta = job.progress > 0.02 ? ` · about ${fmtDuration(elapsed / job.progress - elapsed)} left` : '';
        text = `Rendering clip ${job.segment} of ${job.segments} · ${percent}%${job.speed ? ` · ${job.speed}` : ''}${eta}`;
    } else if (job.state === 'done') {
        text = `Saved ${job.output}\n${fmtBytes(job.size)}, rendered in ${fmtDuration(elapsed)}`;
        if (job.uploadId) text += '\nUploading to Bunny Stream in the background. Follow it from the top bar while you keep editing.';
        if (job.uploadError) text += `\nThe Bunny upload did not start: ${job.uploadError}`;
    } else if (job.state === 'cancelled') {
        text = 'Export cancelled.';
    } else {
        text = `Export failed:\n${job.error}`;
    }
    $('export-bar').style.width = `${job.state === 'done' ? 100 : percent}%`;
    $('export-status').textContent = text;
    showExportForm(false);
}

$('export-open').addEventListener('click', openExport);
$('export-close').addEventListener('click', () => $('export').close());
$('export-browse').addEventListener('click', () => openBrowser('folder'));
$('export-start').addEventListener('click', () => ($('export-form').hidden ? showExportForm(true) : runExport()));
$('export-reveal').addEventListener('click', async () => {
    try {
        await api('POST', `/api/export/${exportJob.id}/reveal`);
    } catch (error) {
        toast(`Could not show the file: ${error.status === 404 ? 'it was moved or deleted' : error.message}`, 'error');
    }
});
$('export-cancel').addEventListener('click', () => exportJob && api('POST', `/api/export/${exportJob.id}/cancel`));

// ---------------------------------------------------------------- bunny uploads

// Uploads run in the server, so they carry on while you edit another project
// or close the tab; this only shows their progress.
let uploads = [];
let uploadStates = null; // id -> last state seen, so changes get a toast

const bunnyConfigured = () => Boolean(state.status?.bunny?.configured);

function renderBunnyExportOptions() {
    const configured = bunnyConfigured();
    $('export-upload').disabled = !configured;
    if (!configured) $('export-upload').checked = false;
    $('export-upload-title-row').hidden = !$('export-upload').checked;
    $('export-bunny-note').textContent = configured
        ? `Uploads to library ${state.status.bunny.libraryId} in the background, so you can keep editing.`
        : 'Add your Bunny Stream library and API key to upload exports.';
    $('export-bunny-setup').textContent = configured ? 'Change…' : 'Set up…';
}

$('export-upload').addEventListener('change', renderBunnyExportOptions);
$('export-bunny-setup').addEventListener('click', openBunnySettings);
$('bunny-settings-open').addEventListener('click', openBunnySettings);

function openBunnySettings() {
    const bunny = state.status.bunny;
    $('bunny-library').value = bunny.libraryId;
    $('bunny-key').value = '';
    $('bunny-key').placeholder = bunny.configured ? 'Saved. Leave blank to keep it.' : 'Library API key';
    $('bunny-settings-note').textContent = bunny.fromEnv
        ? 'BUNNY_STREAM_API_KEY is set in the environment, so the editor uses that key.'
        : 'The key stays on this computer in settings.json in the Retake folder. The browser never sees it.';
    $('bunny-settings').showModal();
}

async function saveBunnySettings() {
    $('bunny-settings-save').disabled = true;
    try {
        state.status.bunny = await api('PUT', '/api/settings/bunny', { libraryId: $('bunny-library').value, apiKey: $('bunny-key').value });
    } catch (error) {
        return toast(`Could not save the Bunny settings: ${error.message}`, 'error');
    } finally {
        $('bunny-settings-save').disabled = false;
    }
    $('bunny-settings').close();
    renderBunnyExportOptions();
    if ($('export').open && !$('export-form').hidden) {
        $('export-upload').checked = true;
        renderBunnyExportOptions();
    }
    if ($('export').open && $('export-form').hidden) showExportForm(false);
    toast(`Connected to Bunny Stream library ${state.status.bunny.libraryId}.`);
}

$('bunny-settings-save').addEventListener('click', saveBunnySettings);
for (const id of ['bunny-library', 'bunny-key']) {
    $(id).addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        saveBunnySettings();
    });
}

$('export-upload-now').addEventListener('click', async () => {
    try {
        const upload = await api('POST', '/api/uploads', { exportId: exportJob.id, title: state.project });
        exportJob = { ...exportJob, uploadId: upload.id, uploadError: null };
    } catch (error) {
        return toast(`Could not start the upload: ${error.message}`, 'error');
    }
    renderExport();
    refreshUploads();
});

async function refreshUploads() {
    try {
        uploads = await api('GET', '/api/uploads');
    } catch {
        return;
    }
    if (uploadStates) {
        for (const u of uploads) {
            const before = uploadStates.get(u.id);
            if (before === u.state) continue;
            if (u.state === 'encoding' && before === 'uploading') toast(`“${u.title}” is uploaded. Bunny is encoding it now.`);
            if (u.state === 'done') toast(`“${u.title}” is ready on Bunny Stream.`);
            if (u.state === 'error') toast(`Uploading “${u.title}” failed:\n${u.error}`, 'error');
        }
    }
    uploadStates = new Map(uploads.map((u) => [u.id, u.state]));
    renderUploads();
}

function uploadDetails(u) {
    const sent = u.size ? u.sent / u.size : 0;
    switch (u.state) {
        case 'uploading': {
            const eta = u.speed > 0 ? ` · about ${fmtDuration((u.size - u.sent) / u.speed)} left` : '';
            const speed = u.speed > 0 ? ` · ${fmtBytes(u.speed)}/s` : '';
            return { progress: sent, text: u.error || `Uploading ${Math.floor(sent * 100)}% · ${fmtBytes(u.sent)} of ${fmtBytes(u.size)}${speed}${eta}` };
        }
        case 'encoding':
            return { progress: u.encodeProgress / 100, kind: 'encoding', text: `Uploaded. Bunny is encoding… ${u.encodeProgress}%` };
        case 'done':
            return { progress: 1, kind: 'done', text: `Ready on Bunny Stream\nVideo ID ${u.videoId}` };
        case 'cancelled':
            return { progress: sent, text: 'Cancelled. The unfinished video was removed from Bunny.' };
        default:
            return { progress: sent, error: true, text: `Failed: ${u.error}` };
    }
}

const shortUploadLabel = (u) => (u.state === 'uploading'
    ? `Uploading ${Math.floor((u.size ? u.sent / u.size : 0) * 100)}%`
    : `Encoding ${u.encodeProgress}%`);

function renderUploads() {
    const active = uploads.filter((u) => u.state === 'uploading' || u.state === 'encoding');
    const toggle = $('uploads-toggle');
    toggle.hidden = !uploads.length;
    const label = active.length === 1 ? shortUploadLabel(active[0])
        : active.length ? `${active.length} uploads` : `Bunny uploads (${uploads.length})`;
    toggle.replaceChildren(icon('upload'), label);
    if ($('uploads-panel').hidden) return;

    const rows = uploads.map((u) => {
        const details = uploadDetails(u);
        const bar = el('div', { className: `progress-bar ${details.kind || ''}` });
        bar.style.width = `${Math.round(details.progress * 100)}%`;
        const actions = el('div', { className: 'actions' });
        if (u.state === 'uploading') {
            const cancel = el('button', { className: 'small danger', textContent: 'Cancel upload' });
            cancel.onclick = () => confirm(`Stop uploading “${u.title}”?`) && api('POST', `/api/uploads/${u.id}/cancel`).then(refreshUploads);
            actions.append(cancel);
        }
        if (u.videoId && u.state !== 'cancelled') {
            const copy = el('button', { className: 'small', textContent: 'Copy video ID' });
            copy.onclick = () => navigator.clipboard.writeText(u.videoId).then(() => toast('Copied the Bunny video ID.'));
            actions.append(copy);
        }
        if (u.state !== 'uploading' && u.state !== 'encoding') {
            const dismiss = el('button', { className: 'small ghost', textContent: 'Dismiss' });
            dismiss.onclick = () => api('DELETE', `/api/uploads/${u.id}`).then(refreshUploads);
            actions.append(dismiss);
        }
        return el('li', {},
            el('div', { className: 'title ellipsis', textContent: u.title, title: u.file }),
            el('div', { className: `line${details.error ? ' error' : ''}`, textContent: details.text }),
            el('div', { className: 'progress' }, bar),
            actions);
    });
    if (!rows.length) rows.push(el('li', { className: 'empty-note', textContent: 'No uploads yet.' }));
    $('uploads-list').replaceChildren(...rows);
}

$('uploads-toggle').addEventListener('click', (e) => {
    e.stopPropagation();
    $('uploads-panel').hidden = !$('uploads-panel').hidden;
    renderUploads();
});
document.addEventListener('click', (e) => {
    if (!$('uploads-panel').hidden && !e.target.closest('.uploads') && !e.target.closest('dialog')) $('uploads-panel').hidden = true;
});

// ---------------------------------------------------------------- controls

$('add-media').addEventListener('click', () => openBrowser('media'));
$('add-media-empty').addEventListener('click', () => openBrowser('media'));
$('append-all').addEventListener('click', () => appendMedia(state.bin));
$('undo').addEventListener('click', undo);
$('redo').addEventListener('click', redo);
$('play').addEventListener('click', togglePlay);

for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => {
        for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t === tab);
        for (const panel of document.querySelectorAll('.tab-panel')) panel.hidden = panel.dataset.tab !== tab.dataset.tab;
    });
}

const openShortcuts = () => $('shortcuts').showModal();
$('shortcuts-open').addEventListener('click', openShortcuts);
$('shortcuts-open-2').addEventListener('click', openShortcuts);
$('go-start').addEventListener('click', () => seek(0));
$('go-end').addEventListener('click', () => seek(totalDuration()));
$('frame-back').addEventListener('click', () => stepFrames(-1));
$('frame-forward').addEventListener('click', () => stepFrames(1));
$('tl-split').addEventListener('click', split);
$('clip-split').addEventListener('click', split);
$('tl-trim-start').addEventListener('click', () => trimToPlayhead('start'));
$('tl-trim-end').addEventListener('click', () => trimToPlayhead('end'));
$('tl-delete').addEventListener('click', deleteSelected);
$('clip-delete').addEventListener('click', deleteSelected);
$('zoom').addEventListener('input', (e) => zoomTo(Number(e.target.value)));
$('zoom-fit').addEventListener('click', () => zoomTo(0));

$('project-select').addEventListener('change', (e) => loadProject(e.target.value));
$('project-rename').addEventListener('click', async () => {
    const to = prompt('Rename project', state.project)?.trim();
    if (!to || to === state.project) return;
    // Write any pending changes first, so the file exists and is current.
    await saveProject();
    let result;
    try {
        result = await api('POST', `${projectUrl(state.project)}/rename`, { to });
    } catch (error) {
        return toast(`Could not rename the project: ${error.message}`, 'error');
    }
    // Keep the export file name in step when it still followed the project name.
    if (!state.exportSettings.name || state.exportSettings.name === state.project) {
        state.exportSettings = { ...state.exportSettings, name: result.name };
    }
    state.project = result.name;
    localStorage.setItem('ve:project', result.name);
    await saveProject();
    await renderProjects();
    toast(`Renamed to “${result.name}”.`);
});

$('project-new').addEventListener('click', async () => {
    const name = prompt('Name for the new project')?.trim();
    if (!name) return;
    await loadProject(name);
    await saveProject();
});

document.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]')) return;
    const field = e.target.closest?.('input, select, textarea');
    if (field && !['range', 'checkbox', 'radio'].includes(field.type)) return;

    const key = e.key.toLowerCase();
    if (e.metaKey || e.ctrlKey) {
        if (key === 'z') {
            e.preventDefault();
            return e.shiftKey ? redo() : undo();
        }
        if (key === 'y') {
            e.preventDefault();
            return redo();
        }
        if (key === 's') {
            e.preventDefault();
            return saveProject();
        }
        return;
    }
    if (e.altKey) return;

    const actions = {
        ' ': togglePlay,
        arrowleft: () => (e.shiftKey ? seek(state.time - 1) : stepFrames(-1)),
        arrowright: () => (e.shiftKey ? seek(state.time + 1) : stepFrames(1)),
        arrowup: () => jumpCut(-1),
        arrowdown: () => jumpCut(1),
        home: () => seek(0),
        end: () => seek(totalDuration()),
        s: split,
        q: () => trimToPlayhead('start'),
        w: () => trimToPlayhead('end'),
        backspace: deleteSelected,
        delete: deleteSelected,
        '+': () => zoomTo(state.zoom + 100),
        '=': () => zoomTo(state.zoom + 100),
        '-': () => zoomTo(state.zoom - 100),
        '?': openShortcuts,
        escape: () => {
            state.selected = null;
            renderInspector();
            requestRender();
        },
    };
    const action = actions[key];
    if (!action) return;
    e.preventDefault();
    action();
});

window.addEventListener('beforeunload', () => {
    if (!saveTimer || !state.project) return;
    fetch(projectUrl(state.project), {
        method: 'PUT',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(projectData()),
    });
});

async function init() {
    try {
        state.status = await api('GET', '/api/status');
    } catch {
        $('stage-message').textContent = 'Cannot reach the editor server. Is it running?';
        return;
    }
    if (state.status.platform !== 'darwin') $('export-reveal').textContent = 'Show in folder';
    renderBunnyExportOptions();
    refreshUploads();
    setInterval(refreshUploads, 1500);
    for (const [format, available] of [['lossless', state.status.tools.libx264], ['prores', state.status.tools.prores]]) {
        const input = document.querySelector(`input[name=format][value=${format}]`);
        input.disabled = !available;
        if (!available) input.closest('label').title = 'Your ffmpeg build does not include this encoder';
    }
    renderPresets();
    const projects = await api('GET', '/api/projects');
    const last = localStorage.getItem('ve:project');
    await loadProject(projects.some((p) => p.name === last) ? last : projects[0]?.name || 'Untitled');
}

init();
