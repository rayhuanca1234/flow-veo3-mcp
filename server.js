// flow-veo3-mcp/server.js
// Servidor Puente Local HTTP + WebSocket (RFC 6455 nativo sin dependencias externas)
// Puerto: 127.0.0.1:3847

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { generateMasterPromptLocally } from './masterPromptLocal.js';
import { listChromeProfiles, findChromeProfile, launchChromeForProfile } from './chromeProfileResolver.js';

const WORKSPACE_ROOT = process.cwd();
const ASSETS_ROOT = path.join(WORKSPACE_ROOT, 'workspace-assets');

const PORT = Number(process.env.FLOW_MCP_PORT || 3847);
const HOST = '127.0.0.1';

process.on('uncaughtException', (err) => {
    console.error('[flow-veo3-mcp] Uncaught exception (server kept alive):', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
    console.error('[flow-veo3-mcp] Unhandled rejection (server kept alive):', reason?.message || reason);
});

const clients = new Set();
const pendingRequests = new Map();
const recentEvents = [];

function pushEvent(evt) {
    recentEvents.push({
        ...evt,
        receivedAt: new Date().toISOString()
    });
    if (recentEvents.length > 100) recentEvents.shift();
}

function encodeWsFrame(text) {
    const payload = Buffer.from(text, 'utf8');
    const len = payload.length;
    let header;
    if (len < 126) {
        header = Buffer.alloc(2);
        header[0] = 0x81;
        header[1] = len;
    } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payload]);
}

function attachWebSocketClient(socket, role = 'unknown') {
    const client = {
        socket,
        role,
        connectedAt: new Date().toISOString(),
        buffer: Buffer.alloc(0),
        fragments: [],
        send(obj) {
            if (socket.destroyed) return false;
            const raw = typeof obj === 'string' ? obj : JSON.stringify(obj);
            socket.write(encodeWsFrame(raw));
            return true;
        }
    };

    clients.add(client);
    pushEvent({ type: 'client_connected', role });

    socket.on('data', (chunk) => {
        client.buffer = Buffer.concat([client.buffer, chunk]);
        while (client.buffer.length >= 2) {
            const firstByte = client.buffer[0];
            const secondByte = client.buffer[1];
            const fin = (firstByte & 0x80) !== 0;
            const opcode = firstByte & 0x0f;
            const masked = (secondByte & 0x80) !== 0;
            let payloadLen = secondByte & 0x7f;
            let offset = 2;

            if (payloadLen === 126) {
                if (client.buffer.length < 4) return;
                payloadLen = client.buffer.readUInt16BE(2);
                offset = 4;
            } else if (payloadLen === 127) {
                if (client.buffer.length < 10) return;
                payloadLen = Number(client.buffer.readBigUInt64BE(2));
                offset = 10;
            }

            const maskLen = masked ? 4 : 0;
            if (client.buffer.length < offset + maskLen + payloadLen) return;

            let maskKey = null;
            if (masked) {
                maskKey = client.buffer.subarray(offset, offset + 4);
                offset += 4;
            }

            const framePayload = Buffer.from(client.buffer.subarray(offset, offset + payloadLen));
            client.buffer = client.buffer.subarray(offset + payloadLen);

            if (masked && maskKey) {
                for (let i = 0; i < framePayload.length; i++) {
                    framePayload[i] ^= maskKey[i & 3];
                }
            }

            if (opcode === 0x08) {
                socket.end();
                return;
            } else if (opcode === 0x09) {
                const pong = Buffer.alloc(2 + framePayload.length);
                pong[0] = 0x8a;
                pong[1] = framePayload.length;
                framePayload.copy(pong, 2);
                socket.write(pong);
                continue;
            } else if (opcode === 0x01 || opcode === 0x00) {
                client.fragments.push(framePayload);
                if (fin) {
                    const fullBuf = Buffer.concat(client.fragments);
                    client.fragments = [];
                    handleIncomingWsMessage(client, fullBuf.toString('utf8'));
                }
            }
        }
    });

    socket.on('close', () => {
        clients.delete(client);
        pushEvent({ type: 'client_disconnected', role: client.role });
    });

    socket.on('error', () => {
        clients.delete(client);
    });
}

function handleIncomingWsMessage(client, rawText) {
    try {
        const msg = JSON.parse(rawText);
        if (msg.type === 'hello' && msg.role) {
            client.role = msg.role;
            return;
        }
        if (msg.type === 'ping') {
            client.send({ type: 'pong', ts: Date.now() });
            return;
        }
        if (msg.type === 'event') {
            pushEvent(msg);
            return;
        }
        if (msg.type === 'response' && msg.id && pendingRequests.has(msg.id)) {
            const pending = pendingRequests.get(msg.id);
            pendingRequests.delete(msg.id);
            clearTimeout(pending.timer);
            if (msg.ok) {
                pending.resolve(msg.result);
            } else {
                pending.reject(new Error(msg.error || 'Error reportado por la extensión'));
            }
        }
    } catch (e) { }
}

function pickActiveClient(preferBackground = false) {
    const list = Array.from(clients).reverse();
    if (preferBackground) {
        for (const c of list) {
            if (c.role === 'background' && !c.socket.destroyed) return c;
        }
    }
    for (const c of list) {
        if (c.role === 'orchestrator' && !c.socket.destroyed) return c;
    }
    for (const c of list) {
        if (c.role === 'background' && !c.socket.destroyed) return c;
    }
    for (const c of list) {
        if (!c.socket.destroyed) return c;
    }
    return null;
}

export function resolveFileToDataUrl(val) {
    if (!val || typeof val !== 'string') return val;
    const trimmed = val.trim();
    if (trimmed.startsWith('data:') || trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        return trimmed;
    }
    const resolvedPath = path.isAbsolute(trimmed) ? trimmed : path.resolve(WORKSPACE_ROOT, trimmed);
    if (fs.existsSync(resolvedPath)) {
        const ext = path.extname(resolvedPath).toLowerCase().replace('.', '');
        const mime = (ext === 'jpg' || ext === 'jpeg') ? 'image/jpeg'
            : (ext === 'webp' ? 'image/webp'
            : (ext === 'gif' ? 'image/gif'
            : (ext === 'mp4' ? 'video/mp4' : 'image/png')));
        const buf = fs.readFileSync(resolvedPath);
        return `data:${mime};base64,${buf.toString('base64')}`;
    }
    return trimmed;
}

export async function ensureExtensionConnected(account = null, waitMs = 12000, targetUrl = 'https://labs.google/fx/tools/flow') {
    if (pickActiveClient()) return true;

    const acc = account || process.env.account || process.env.ACCOUNT || null;
    const resolvedProfile = findChromeProfile(acc);
    const wakeUrl = targetUrl.includes('mcp=1') ? targetUrl : `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}mcp=1`;
    console.log(`[flow-veo3-mcp] Auto-abriendo Google Chrome para el perfil: "${resolvedProfile?.name || resolvedProfile?.directory || 'Default'}" en ${wakeUrl}...`);
    launchChromeForProfile({
        account: acc,
        targetUrl: wakeUrl
    });

    const start = Date.now();
    while ((Date.now() - start) < waitMs) {
        await new Promise(r => setTimeout(r, 600));
        if (pickActiveClient()) return true;
    }
    return Boolean(pickActiveClient());
}

export async function sendCommandToExtension(command, params = {}, timeoutMs = 900000) {
    const preferBg = Boolean(params?.noExtensionPopup || params?.mcpLite);
    if (!pickActiveClient(preferBg)) {
        let targetUrl = 'https://labs.google/fx/tools/flow';
        const engine = String(params.engine || params.app || '').toLowerCase();
        if (engine.includes('gemini')) targetUrl = 'https://gemini.google.com/app';
        else if (engine.includes('vids') || engine.includes('lyria')) targetUrl = 'https://docs.google.com/videos/';
        else if (engine.includes('music') || engine.includes('flowmusic')) targetUrl = 'https://www.flowmusic.app/';
        await ensureExtensionConnected(params.account, 12000, targetUrl);
    }

    const client = pickActiveClient(preferBg);
    if (!client) {
        throw new Error(
            'No hay conexión activa con el navegador Chrome en ws://127.0.0.1:3847. ' +
            'Asegúrate de tener Google Chrome abierto en la cuenta correcta.'
        );
    }

    // Normalizar imágenes locales a DataURL para que el navegador las reciba sin bloqueos de seguridad de disco
    const normalizedParams = { ...params };
    if (normalizedParams.image) {
        normalizedParams.image = resolveFileToDataUrl(normalizedParams.image);
    }
    if (normalizedParams.baseImage) {
        normalizedParams.baseImage = resolveFileToDataUrl(normalizedParams.baseImage);
    }
    if (Array.isArray(normalizedParams.ingredients)) {
        normalizedParams.ingredients = normalizedParams.ingredients.map(ing => {
            if (typeof ing === 'object' && ing) {
                return {
                    ...ing,
                    image: resolveFileToDataUrl(ing.image || ing.src || null)
                };
            }
            return ing;
        });
    }

    return new Promise((resolve, reject) => {
        const id = `mcp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const timer = setTimeout(() => {
            pendingRequests.delete(id);
            reject(new Error(`Timeout (${Math.round(timeoutMs / 1000)}s) esperando respuesta de la extensión para el comando "${command}".`));
        }, timeoutMs);

        pendingRequests.set(id, { resolve, reject, timer });
        client.send({
            type: 'command',
            id,
            command,
            params: normalizedParams
        });
    });
}

async function exportAndSaveAssetsToDisk({
    projectSlug = 'proyecto-actual',
    editorMode = 'native',
    overwriteOriginals = false
} = {}) {
    const exported = await sendCommandToExtension('export_assets', {}, 600000);
    const titleSlug = exported.storyboard?.titulo_proyecto
        ? String(exported.storyboard.titulo_proyecto).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
        : null;
    const safeSlug = String(projectSlug && projectSlug !== 'proyecto-actual' ? projectSlug : (titleSlug || 'proyecto-actual'))
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-');

    const outDir = path.join(ASSETS_ROOT, safeSlug);
    const origDir = path.join(outDir, 'original');
    const charsDir = path.join(outDir, 'personajes');
    const actualDir = path.join(ASSETS_ROOT, 'proyecto-actual');

    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(origDir, { recursive: true });
    fs.mkdirSync(charsDir, { recursive: true });
    fs.mkdirSync(actualDir, { recursive: true });

    const sbPath = path.join(outDir, 'storyboard.json');
    fs.writeFileSync(sbPath, JSON.stringify(exported.storyboard || {}, null, 2), 'utf8');
    fs.writeFileSync(path.join(actualDir, 'storyboard.json'), JSON.stringify(exported.storyboard || {}, null, 2), 'utf8');

    const savedCharacters = [];
    const savedImages = [];
    const savedVideos = [];

    for (const ch of (exported.characters || [])) {
        if (ch.src && ch.src.startsWith('data:image/')) {
            const cleanTag = String(ch.tag || 'personaje').replace(/[^a-zA-Z0-9_-]+/g, '_');
            const base64Clean = ch.src.replace(/^data:image\/[^;]+;(?:flowuuid=[^;]+;)?base64,/, '');
            const filePath = path.join(charsDir, `${cleanTag}.png`);
            fs.writeFileSync(filePath, Buffer.from(base64Clean, 'base64'));
            savedCharacters.push({ tag: ch.tag, path: filePath });
        }
    }

    for (const img of (exported.images || [])) {
        const num = String(img.sceneNumber || (Number(img.index) + 1)).padStart(2, '0');
        if (img.src && img.src.startsWith('data:image/')) {
            const base64Clean = img.src.replace(/^data:image\/[^;]+;(?:flowuuid=[^;]+;)?base64,/, '');
            const buf = Buffer.from(base64Clean, 'base64');
            const filePath = path.join(outDir, `escena_${num}.png`);
            const origPath = path.join(origDir, `escena_${num}.png`);
            fs.writeFileSync(filePath, buf);
            if (overwriteOriginals || !fs.existsSync(origPath)) {
                fs.writeFileSync(origPath, buf);
            }
            fs.writeFileSync(path.join(actualDir, `escena_${num}.png`), buf);
            savedImages.push({ sceneNumber: Number(num), path: filePath, originalPath: origPath });
        }
    }

    for (const vid of (exported.videos || [])) {
        const num = String(vid.sceneNumber || (Number(vid.index) + 1)).padStart(2, '0');
        const destPath = path.join(outDir, `escena_${num}.mp4`);
        const origPath = path.join(origDir, `escena_${num}.mp4`);
        let savedSource = null;

        if (vid.downloadedFilename && fs.existsSync(vid.downloadedFilename)) {
            fs.copyFileSync(vid.downloadedFilename, destPath);
            savedSource = 'chrome_download';
        } else if (vid.base64Data && vid.base64Data.startsWith('data:')) {
            const base64Clean = vid.base64Data.replace(/^data:[^;]+;base64,/, '');
            fs.writeFileSync(destPath, Buffer.from(base64Clean, 'base64'));
            savedSource = 'blob_base64';
        }

        if (savedSource && fs.existsSync(destPath)) {
            if (overwriteOriginals || !fs.existsSync(origPath)) {
                fs.copyFileSync(destPath, origPath);
            }
            fs.copyFileSync(destPath, path.join(actualDir, `escena_${num}.mp4`));
            savedVideos.push({
                sceneNumber: Number(num),
                path: destPath,
                originalPath: origPath,
                source: savedSource
            });
        }
    }

    savedVideos.sort((a, b) => a.sceneNumber - b.sceneNumber);

    let syncedEditorDir = null;
    if (editorMode === 'hyperframes') {
        syncedEditorDir = path.join(WORKSPACE_ROOT, 'hyperframes-renderer', 'assets', safeSlug);
        fs.mkdirSync(syncedEditorDir, { recursive: true });
        for (const v of savedVideos) {
            const srcToCopy = fs.existsSync(v.originalPath) ? v.originalPath : v.path;
            fs.copyFileSync(srcToCopy, path.join(syncedEditorDir, path.basename(v.path)));
        }
        for (const im of savedImages) {
            const srcToCopy = fs.existsSync(im.originalPath) ? im.originalPath : im.path;
            fs.copyFileSync(srcToCopy, path.join(syncedEditorDir, path.basename(im.path)));
        }
    } else if (editorMode === 'remotion') {
        syncedEditorDir = path.join(WORKSPACE_ROOT, 'remotion-renderer', 'public', safeSlug);
        fs.mkdirSync(syncedEditorDir, { recursive: true });
        for (const v of savedVideos) {
            const srcToCopy = fs.existsSync(v.originalPath) ? v.originalPath : v.path;
            fs.copyFileSync(srcToCopy, path.join(syncedEditorDir, path.basename(v.path)));
        }
        for (const im of savedImages) {
            const srcToCopy = fs.existsSync(im.originalPath) ? im.originalPath : im.path;
            fs.copyFileSync(srcToCopy, path.join(syncedEditorDir, path.basename(im.path)));
        }
    }

    return {
        ok: true,
        projectSlug: safeSlug,
        outputDirectory: outDir,
        originalsDirectory: origDir,
        storyboardPath: sbPath,
        savedCharacters,
        savedImages,
        savedVideos,
        editorMode,
        syncedEditorDir
    };
}

async function resolveFinalRenderedVideoOnDisk({ outDir, savedVideos = [], nativeRenderResult = null }) {
    const actualDir = path.join(ASSETS_ROOT, 'proyecto-actual');
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(actualDir, { recursive: true });
    const finalOutPath = path.join(outDir, 'video_final_renderizado.mp4');
    const actualOutPath = path.join(actualDir, 'video_final_renderizado.mp4');

    if (nativeRenderResult?.videoUrl && /^https?:\/\//i.test(nativeRenderResult.videoUrl)) {
        const resp = await fetch(nativeRenderResult.videoUrl);
        if (resp.ok) {
            const buf = Buffer.from(await resp.arrayBuffer());
            if (buf.length > 1000) {
                fs.writeFileSync(finalOutPath, buf);
                fs.writeFileSync(actualOutPath, buf);
                return {
                    renderSource: 'cloud_run_facereels',
                    cloudVideoUrl: nativeRenderResult.videoUrl,
                    finalVideoPath: finalOutPath,
                    sizeBytes: buf.length
                };
            }
        }
    }

    if (nativeRenderResult?.fallbackToLocalFfmpeg && savedVideos.length > 0) {
        const concatListPath = path.join(outDir, 'ffmpeg_concat_list.txt');
        const sorted = [...savedVideos].sort((a, b) => a.sceneNumber - b.sceneNumber);
        const listContent = sorted
            .map(v => `file '${v.path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
            .join('\n');
        fs.writeFileSync(concatListPath, listContent, 'utf8');

        try {
            execFileSync('ffmpeg', [
                '-y', '-f', 'concat', '-safe', '0',
                '-i', concatListPath,
                '-c', 'copy',
                finalOutPath
            ], { stdio: 'ignore' });
        } catch (_) {
            const inputs = [];
            const filterParts = [];
            sorted.forEach((v, idx) => {
                inputs.push('-i', v.path);
                filterParts.push(`[${idx}:v][${idx}:a]`);
            });
            execFileSync('ffmpeg', [
                '-y',
                ...inputs,
                '-filter_complex', `${filterParts.join('')}concat=n=${sorted.length}:v=1:a=1[v][a]`,
                '-map', '[v]', '-map', '[a]',
                '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p',
                '-c:a', 'aac', '-ar', '44100',
                finalOutPath
            ], { stdio: 'ignore' });
        }

        if (fs.existsSync(finalOutPath)) {
            fs.copyFileSync(finalOutPath, actualOutPath);
            const stat = fs.statSync(finalOutPath);
            return {
                renderSource: 'local_ffmpeg_fallback',
                cloudVideoUrl: null,
                finalVideoPath: finalOutPath,
                sizeBytes: stat.size
            };
        }
    }

    return null;
}

async function saveStandaloneMediaToDisk({ base64Data = null, src = null, downloadedFilename = null, outputPath = null, defaultExt = 'mp4', prefix = 'media' }) {
    const destPath = outputPath
        ? (path.isAbsolute(outputPath) ? outputPath : path.resolve(WORKSPACE_ROOT, outputPath))
        : path.join(ASSETS_ROOT, 'standalone', `${prefix}_${Date.now()}.${defaultExt}`);

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    let saved = false;

    if (downloadedFilename && fs.existsSync(downloadedFilename)) {
        fs.copyFileSync(downloadedFilename, destPath);
        saved = true;
    } else if (base64Data && typeof base64Data === 'string' && base64Data.startsWith('data:')) {
        const cleanB64 = base64Data.replace(/^data:[^;]+;(?:flowuuid=[^;]+;)?base64,/, '');
        const buf = Buffer.from(cleanB64, 'base64');
        const head = buf.subarray(0, 64).toString('utf8').trim().toLowerCase();
        if (!head.startsWith('<!doctype') && !head.startsWith('<html')) {
            fs.writeFileSync(destPath, buf);
            saved = true;
        }
    } else if (src && typeof src === 'string' && src.startsWith('data:')) {
        const cleanB64 = src.replace(/^data:[^;]+;(?:flowuuid=[^;]+;)?base64,/, '');
        const buf = Buffer.from(cleanB64, 'base64');
        const head = buf.subarray(0, 64).toString('utf8').trim().toLowerCase();
        if (!head.startsWith('<!doctype') && !head.startsWith('<html')) {
            fs.writeFileSync(destPath, buf);
            saved = true;
        }
    } else if (src && typeof src === 'string' && /^https?:\/\//i.test(src)) {
        try {
            const resp = await fetch(src);
            const ct = String(resp.headers.get('content-type') || '').toLowerCase();
            if (resp.ok && !ct.includes('text/html') && !ct.includes('application/xhtml')) {
                const buf = Buffer.from(await resp.arrayBuffer());
                const head = buf.subarray(0, 64).toString('utf8').trim().toLowerCase();
                if (buf.length > 500 && !head.startsWith('<!doctype') && !head.startsWith('<html')) {
                    fs.writeFileSync(destPath, buf);
                    saved = true;
                }
            }
        } catch (_) {}
    }

    if (saved && fs.existsSync(destPath)) {
        const stat = fs.statSync(destPath);
        return {
            savedFilePath: destPath,
            sizeBytes: stat.size
        };
    }
    return null;
}

async function generateStandaloneVoiceover({ text, lang = 'es', voice = 'es-MX-DaliaNeural', outputPath = null }) {
    if (!text || typeof text !== 'string') {
        throw new Error('Falta el texto ("text") para generar la voz en off.');
    }

    const destPath = outputPath
        ? (path.isAbsolute(outputPath) ? outputPath : path.resolve(WORKSPACE_ROOT, outputPath))
        : path.join(ASSETS_ROOT, 'standalone', `voiceover_${Date.now()}.mp3`);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    // 1. Intentar con edge-tts si está disponible en el sistema
    try {
        execFileSync('edge-tts', ['--voice', voice, '--text', text, '--write-media', destPath], { stdio: 'ignore' });
        if (fs.existsSync(destPath) && fs.statSync(destPath).size > 200) {
            return {
                ok: true,
                engine: 'edge-tts',
                voice,
                savedFilePath: destPath,
                sizeBytes: fs.statSync(destPath).size
            };
        }
    } catch (_) {}

    // 2. Fallback directo a Google TTS MP3 por fragmentos (alta calidad, 0 dependencias externas)
    const cleanLang = String(lang || 'es').split('-')[0].toLowerCase();
    const chunks = [];
    const words = text.trim().split(/\s+/);
    let current = '';
    for (const w of words) {
        if ((current + ' ' + w).trim().length > 180) {
            if (current) chunks.push(current.trim());
            current = w;
        } else {
            current = (current + ' ' + w).trim();
        }
    }
    if (current) chunks.push(current.trim());

    const buffers = [];
    for (const chunk of chunks) {
        const ttsUrl = `https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8&tl=${encodeURIComponent(cleanLang)}&q=${encodeURIComponent(chunk)}`;
        const resp = await fetch(ttsUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            }
        });
        if (resp.ok) {
            buffers.push(Buffer.from(await resp.arrayBuffer()));
        }
    }

    if (buffers.length === 0) {
        throw new Error('No se pudo sintetizar el audio de voz en off.');
    }

    const finalBuf = Buffer.concat(buffers);
    fs.writeFileSync(destPath, finalBuf);
    return {
        ok: true,
        engine: 'google-tts',
        lang: cleanLang,
        savedFilePath: destPath,
        sizeBytes: finalBuf.length
    };
}

const DEFAULT_FACEREELS_URL = 'https://app-facereels-482206611965.us-central1.run.app';
const SOCIAL_MCP_CONFIG_FILE = path.join(os.homedir(), '.social-publisher-mcp.json');
const LITE_REGISTRY_FILE = path.join(WORKSPACE_ROOT, 'flow-lite-mcp', 'registry.json');

function loadLocalFacereelsConfig() {
    try {
        if (fs.existsSync(SOCIAL_MCP_CONFIG_FILE)) {
            const raw = JSON.parse(fs.readFileSync(SOCIAL_MCP_CONFIG_FILE, 'utf8'));
            return {
                apiKey: String(raw.apiKey || '').trim(),
                serverUrl: String(raw.url || raw.serverUrl || '').trim().replace(/\/+$/, '')
            };
        }
    } catch (_) {}
    return { apiKey: '', serverUrl: '' };
}

function saveLocalFacereelsConfig(apiKey, serverUrl) {
    try {
        const cleanKey = String(apiKey || '').trim();
        const cleanUrl = String(serverUrl || DEFAULT_FACEREELS_URL).trim().replace(/\/+$/, '');
        if (!cleanKey.startsWith('fr_')) return;
        let existing = {};
        if (fs.existsSync(SOCIAL_MCP_CONFIG_FILE)) {
            try { existing = JSON.parse(fs.readFileSync(SOCIAL_MCP_CONFIG_FILE, 'utf8')); } catch (_) {}
        }
        fs.writeFileSync(SOCIAL_MCP_CONFIG_FILE, JSON.stringify({
            ...existing,
            url: cleanUrl,
            apiKey: cleanKey
        }, null, 2), 'utf8');
    } catch (_) {}
}

async function resolveFacereelsCredentials(explicitApiKey = null, explicitServerUrl = null) {
    let apiKey = String(explicitApiKey || '').trim();
    let serverUrl = String(explicitServerUrl || '').trim().replace(/\/+$/, '');
    let projectTitle = '';
    let projectDescription = '';
    let source = explicitApiKey ? 'explicit_param' : null;

    // 1. Consultar a la extensión de Chrome si está conectada (o si se pasó apiKey para sincronizarla)
    if (pickActiveClient()) {
        try {
            const extCreds = await sendCommandToExtension('get_facereels_credentials', {
                apiKey: apiKey || undefined,
                serverUrl: serverUrl || undefined
            }, 6000);
            if (extCreds && extCreds.ok) {
                if (!apiKey && extCreds.apiKey) {
                    apiKey = String(extCreds.apiKey).trim();
                    source = 'chrome_extension';
                }
                if (!serverUrl && extCreds.serverUrl) {
                    serverUrl = String(extCreds.serverUrl).trim().replace(/\/+$/, '');
                }
                projectTitle = extCreds.projectTitle || '';
                projectDescription = extCreds.projectDescription || '';
            }
        } catch (_) {}
    }

    // 2. Consultar ~/.social-publisher-mcp.json si aún no tenemos apiKey
    const localCfg = loadLocalFacereelsConfig();
    if (!apiKey && localCfg.apiKey) {
        apiKey = localCfg.apiKey;
        source = 'social_publisher_config';
    }
    if (!serverUrl && localCfg.serverUrl) {
        serverUrl = localCfg.serverUrl;
    }

    // 3. Variables de entorno
    if (!apiKey && process.env.FACEREELS_API_KEY) {
        apiKey = String(process.env.FACEREELS_API_KEY).trim();
        source = 'env';
    }
    if (!serverUrl && process.env.FACEREELS_URL) {
        serverUrl = String(process.env.FACEREELS_URL).trim().replace(/\/+$/, '');
    }

    if (!serverUrl) {
        serverUrl = DEFAULT_FACEREELS_URL;
    }

    const isLinked = Boolean(apiKey && apiKey.startsWith('fr_') && apiKey.length >= 10);
    if (isLinked) {
        saveLocalFacereelsConfig(apiKey, serverUrl);
    }

    return {
        isLinked,
        apiKey: isLinked ? apiKey : null,
        serverUrl,
        projectTitle,
        projectDescription,
        source
    };
}

function resolveVideoPathFromInput(ref) {
    if (!ref || typeof ref !== 'string') return null;
    const clean = ref.trim();
    if (!clean) return null;

    // Si es "last_video" o "@tag" o UUID en flow-lite-mcp/registry.json
    try {
        if (fs.existsSync(LITE_REGISTRY_FILE)) {
            const reg = JSON.parse(fs.readFileSync(LITE_REGISTRY_FILE, 'utf8'));
            const assets = Array.isArray(reg.assets) ? reg.assets : [];
            if (clean === 'last_video' && reg.lastVideoUuid) {
                const found = assets.find(a => a.uuid === reg.lastVideoUuid && a.savedFilePath);
                if (found && fs.existsSync(found.savedFilePath)) return found.savedFilePath;
            }
            const tagClean = clean.startsWith('@') ? clean.toLowerCase() : `@${clean.toLowerCase()}`;
            const byTagOrUuid = assets.find(a =>
                a.type === 'video' &&
                a.savedFilePath &&
                (String(a.tag || '').toLowerCase() === tagClean || a.uuid === clean || String(a.name || '').toLowerCase() === clean.toLowerCase())
            );
            if (byTagOrUuid && fs.existsSync(byTagOrUuid.savedFilePath)) {
                return byTagOrUuid.savedFilePath;
            }
        }
    } catch (_) {}

    const candidate = path.isAbsolute(clean) ? clean : path.resolve(WORKSPACE_ROOT, clean);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
    }
    return null;
}

async function uploadVideosToFacereelsProjects(body = {}) {
    const creds = await resolveFacereelsCredentials(body.apiKey, body.serverUrl);
    if (!creds.isLinked || !creds.apiKey) {
        return {
            ok: false,
            linked: false,
            error: '⚠️ No tienes una API Key de Facereels vinculada (debe iniciar con "fr_..."). Por favor, vincula tu Facereels API Key en la extensión (sección Publicación Social / Mis Proyectos) o pásala en el parámetro "apiKey" para poder subir tus vídeos MP4 a Mis Proyectos de Facereels.'
        };
    }

    const projectSlug = String(body.projectSlug || 'proyecto-actual').toLowerCase().replace(/[^a-z0-9-_]+/g, '-');
    const outDir = path.join(ASSETS_ROOT, projectSlug);
    const uploadMode = String(body.uploadMode || 'auto').toLowerCase(); // 'auto' | 'combined' | 'scenes'
    const combineScenes = body.combineScenes !== undefined ? Boolean(body.combineScenes) : (uploadMode !== 'scenes');

    let targetFiles = [];

    // 1. Si el usuario/agente especificó videoPath o videoPaths explícitamente
    const rawInputs = [];
    if (body.videoPath) rawInputs.push(body.videoPath);
    if (Array.isArray(body.videoPaths)) rawInputs.push(...body.videoPaths);

    for (const item of rawInputs) {
        const resolved = resolveVideoPathFromInput(item);
        if (resolved && !targetFiles.includes(resolved)) {
            targetFiles.push(resolved);
        }
    }

    // 2. Si no se especificaron rutas explícitas, buscar los vídeos generados del proyecto activo o de registry.json
    if (targetFiles.length === 0) {
        // Primero intentar sincronizar/exportar desde la extensión si está conectada
        if (pickActiveClient()) {
            try {
                const exported = await exportAndSaveAssetsToDisk({
                    projectSlug,
                    editorMode: 'native',
                    overwriteOriginals: false
                });
                if (combineScenes && exported.savedVideos && exported.savedVideos.length > 0) {
                    const finalVid = await resolveFinalRenderedVideoOnDisk({
                        outDir: exported.outputDirectory,
                        savedVideos: exported.savedVideos,
                        nativeRenderResult: null
                    });
                    if (finalVid?.finalVideoPath && fs.existsSync(finalVid.finalVideoPath)) {
                        targetFiles.push(finalVid.finalVideoPath);
                    }
                }
                if (targetFiles.length === 0 && Array.isArray(exported.savedVideos)) {
                    for (const sv of exported.savedVideos) {
                        if (sv.path && fs.existsSync(sv.path)) targetFiles.push(sv.path);
                    }
                }
            } catch (_) {}
        }

        // Revisar en workspace-assets/<projectSlug>/ en disco
        if (targetFiles.length === 0 && fs.existsSync(outDir)) {
            const finalMp4 = path.join(outDir, 'video_final_renderizado.mp4');
            if (combineScenes && fs.existsSync(finalMp4) && fs.statSync(finalMp4).size > 1000) {
                targetFiles.push(finalMp4);
            } else {
                const sceneFiles = fs.readdirSync(outDir)
                    .filter(f => /^scene_\d+\.mp4$/i.test(f))
                    .sort((a, b) => {
                        const na = parseInt(a.replace(/\D+/g, ''), 10) || 0;
                        const nb = parseInt(b.replace(/\D+/g, ''), 10) || 0;
                        return na - nb;
                    })
                    .map(f => path.join(outDir, f));

                if (sceneFiles.length > 1 && combineScenes) {
                    const combinedInfo = await resolveFinalRenderedVideoOnDisk({
                        outDir,
                        savedVideos: sceneFiles.map((p, idx) => ({ sceneNumber: idx + 1, path: p })),
                        nativeRenderResult: null
                    });
                    if (combinedInfo?.finalVideoPath && fs.existsSync(combinedInfo.finalVideoPath)) {
                        targetFiles.push(combinedInfo.finalVideoPath);
                    } else {
                        targetFiles.push(...sceneFiles);
                    }
                } else if (sceneFiles.length > 0) {
                    targetFiles.push(...sceneFiles);
                }
            }
        }

        // Revisar el último vídeo en flow-lite-mcp/registry.json si sigue vacío
        if (targetFiles.length === 0) {
            const lastLiteVideo = resolveVideoPathFromInput('last_video');
            if (lastLiteVideo) targetFiles.push(lastLiteVideo);
        }
    }

    // Si se pasaron múltiples escenas y combineScenes === true con uploadMode === 'combined', unirlas en un solo MP4 antes de subir
    if (targetFiles.length > 1 && uploadMode === 'combined') {
        fs.mkdirSync(outDir, { recursive: true });
        const combinedInfo = await resolveFinalRenderedVideoOnDisk({
            outDir,
            savedVideos: targetFiles.map((p, idx) => ({ sceneNumber: idx + 1, path: p })),
            nativeRenderResult: null
        });
        if (combinedInfo?.finalVideoPath && fs.existsSync(combinedInfo.finalVideoPath)) {
            targetFiles = [combinedInfo.finalVideoPath];
        }
    }

    if (targetFiles.length === 0) {
        return {
            ok: false,
            linked: true,
            error: 'No se encontraron archivos .mp4 generados para subir a Facereels. Genera un vídeo primero o indica la ruta en "videoPath" / "videoPaths".'
        };
    }

    const effectiveTitle = String(body.title || creds.projectTitle || path.basename(targetFiles[0], path.extname(targetFiles[0]))).trim();
    const effectiveDescription = String(body.description || creds.projectDescription || '').trim();

    const createdList = [];
    const errorsList = [];

    for (let idx = 0; idx < targetFiles.length; idx++) {
        const filePath = targetFiles[idx];
        const fileStat = fs.statSync(filePath);
        const fileName = path.basename(filePath).endsWith('.mp4')
            ? path.basename(filePath)
            : `${path.basename(filePath)}.mp4`;
        const itemTitle = targetFiles.length === 1
            ? effectiveTitle
            : `${effectiveTitle} (${idx + 1}/${targetFiles.length})`;

        // Deduplicación compartida: evitar subir el mismo archivo más de una vez (salvo force: true)
        const UPLOAD_LEDGER_PATH = path.join(os.homedir(), '.facereels-mcp-uploads.json');
        const computeFp = (absP, titleStr, srvUrl) => {
            const st = fs.statSync(absP);
            const fd = fs.openSync(absP, 'r');
            try {
                const sampleSize = Math.min(65536, st.size);
                const head = Buffer.alloc(sampleSize);
                fs.readSync(fd, head, 0, sampleSize, 0);
                const tail = Buffer.alloc(sampleSize);
                fs.readSync(fd, tail, 0, sampleSize, Math.max(0, st.size - sampleSize));
                return crypto.createHash('sha256')
                    .update(`${srvUrl}|${titleStr.toLowerCase()}|${st.size}|`)
                    .update(head)
                    .update(tail)
                    .digest('hex');
            } finally {
                fs.closeSync(fd);
            }
        };
        const readLedger = () => {
            try {
                if (fs.existsSync(UPLOAD_LEDGER_PATH)) return JSON.parse(fs.readFileSync(UPLOAD_LEDGER_PATH, 'utf8'));
            } catch (_) {}
            return {};
        };
        const writeLedger = (fpKey, entry) => {
            try {
                const l = readLedger();
                l[fpKey] = { ...entry, updatedAt: new Date().toISOString() };
                fs.writeFileSync(UPLOAD_LEDGER_PATH, JSON.stringify(l, null, 2), 'utf8');
            } catch (_) {}
        };

        const fp = computeFp(filePath, itemTitle, creds.serverUrl);
        if (!body.force) {
            const existing = readLedger()[fp];
            if (existing && existing.project_id && existing.status !== 'error') {
                createdList.push({
                    project_id: existing.project_id,
                    title: existing.title || itemTitle,
                    status: existing.status || 'completed',
                    storage_backend: 'cloudflare',
                    video_url: existing.video_url || '',
                    serve_url: existing.serve_url || '',
                    deduplicated: true
                });
                continue;
            }
        }

        // Detectar duración real con ffprobe (soporta hasta 10 minutos = 600s)
        let durSec = 16;
        try {
            const probeOut = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', filePath]).toString());
            durSec = parseFloat(probeOut?.format?.duration || '16') || 16;
        } catch (_) {}

        if (durSec > 600) {
            errorsList.push(`El vídeo "${fileName}" dura ${Math.round(durSec)}s y supera el máximo permitido de 10 minutos (600s).`);
            continue;
        }

        const escenasPayload = [];
        let serveUrl = '';

        // 1. Subir el MP4 original intacto en 1 petición si pesa <= 28MB (preserva 100% aspecto 16:9 / 9:16 / 1:1 y FPS)
        if (fileStat.size > 28 * 1024 * 1024) {
            const tmpDir = path.join(os.tmpdir(), `fr_flow_chunks_${Date.now()}_${idx}`);
            fs.mkdirSync(tmpDir, { recursive: true });
            try {
                const segPattern = path.join(tmpDir, 'chunk_%03d.mp4');
                execFileSync('ffmpeg', [
                    '-y', '-i', filePath,
                    '-vf', 'scale=w=min(1280\\,iw):h=min(1280\\,ih):force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2',
                    '-r', '30',
                    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p',
                    '-c:a', 'aac', '-b:a', '128k',
                    '-f', 'segment', '-segment_time', '12', '-reset_timestamps', '1',
                    '-movflags', '+faststart',
                    segPattern
                ], { stdio: 'ignore', timeout: 300000 });

                const chunkFiles = fs.readdirSync(tmpDir)
                    .filter(f => f.endsWith('.mp4'))
                    .sort()
                    .map(f => path.join(tmpDir, f));

                for (let c = 0; c < chunkFiles.length; c++) {
                    const cBuf = fs.readFileSync(chunkFiles[c]);
                    const upForm = new FormData();
                    upForm.append('video', new Blob([cBuf], { type: 'video/mp4' }), path.basename(chunkFiles[c]));
                    const upResp = await fetch(`${creds.serverUrl}/api/editor/upload_video`, {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${creds.apiKey}`,
                            'X-Api-Key': creds.apiKey
                        },
                        body: upForm
                    });
                    if (upResp.status === 401 || upResp.status === 403) {
                        return {
                            ok: false,
                            linked: false,
                            httpStatus: upResp.status,
                            error: `❌ La API Key de Facereels fue rechazada por el servidor (${upResp.status}). Verifica que tu API Key (fr_...) esté activa en tu cuenta de Facereels.`
                        };
                    }
                    const upData = await upResp.json().catch(() => ({}));
                    if (upResp.ok && upData.video_url) {
                        const cUrl = upData.video_url.startsWith('http')
                            ? upData.video_url
                            : `${creds.serverUrl}${upData.video_url}`;
                        if (!serveUrl) serveUrl = cUrl;
                        escenasPayload.push({ media_url: cUrl, texto: '' });
                    } else {
                        errorsList.push(upData.error || upData.message || `Error en /api/editor/upload_video segmento ${c + 1} (HTTP ${upResp.status})`);
                    }
                }
            } finally {
                try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
            }
        } else {
            const fileBuf = fs.readFileSync(filePath);
            const upForm = new FormData();
            upForm.append('video', new Blob([fileBuf], { type: 'video/mp4' }), fileName);

            const upResp = await fetch(`${creds.serverUrl}/api/editor/upload_video`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${creds.apiKey}`,
                    'X-Api-Key': creds.apiKey
                },
                body: upForm
            });

            if (upResp.status === 401 || upResp.status === 403) {
                return {
                    ok: false,
                    linked: false,
                    httpStatus: upResp.status,
                    error: `❌ La API Key de Facereels fue rechazada por el servidor (${upResp.status}). Verifica que tu API Key (fr_...) esté activa en tu cuenta de Facereels.`
                };
            }

            const upData = await upResp.json().catch(() => ({}));
            if (!upResp.ok || !upData.video_url) {
                errorsList.push(upData.error || upData.message || `Error en /api/editor/upload_video (HTTP ${upResp.status})`);
                continue;
            }

            serveUrl = upData.video_url.startsWith('http')
                ? upData.video_url
                : `${creds.serverUrl}${upData.video_url}`;
            escenasPayload.push({ media_url: serveUrl, texto: '' });
        }

        if (escenasPayload.length === 0) {
            errorsList.push('No se pudieron subir los segmentos a /api/editor/upload_video');
            continue;
        }

        // 2. Registrar y persistir permanentemente en Cloudflare R2 + "Mis Proyectos" mediante /api/render/create
        const renderPayload = {
            nombre_proyecto: itemTitle,
            modo: 'videos',
            guion_audio: '',
            voiceover_url: '',
            socialMetadata: {
                titulo: itemTitle,
                descripcion: effectiveDescription,
                canales_destino: []
            },
            config: {
                bg_music_url: '',
                volumen_musica: 0,
                velocidad_musica: 1,
                subtitulado: false,
                voz_ia: 'es-MX-DaliaNeural',
                fps: 30,
                sub_word_group: 1,
                sub_font_size_pct: 0.075,
                sub_text_color: '#ffffff',
                sub_stroke_color: '#000000',
                sub_box_color: '#ff3cac',
                sub_box_opacity: 0.6,
                vert_pos: 80,
                sub_sync_offset: 0,
                sub_theme: 'none',
                backend_url: creds.serverUrl
            },
            escenas: escenasPayload
        };

        const createResp = await fetch(`${creds.serverUrl}/api/render/create`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${creds.apiKey}`,
                'X-Api-Key': creds.apiKey,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(renderPayload)
        });
        const createData = await createResp.json().catch(() => ({}));
        if (!createResp.ok || !createData.job_id) {
            errorsList.push(createData.error || createData.message || `Error en /api/render/create (HTTP ${createResp.status})`);
            continue;
        }

        const jobId = createData.job_id;
        writeLedger(fp, {
            project_id: jobId,
            title: itemTitle,
            status: 'processing',
            video_url: serveUrl,
            serve_url: serveUrl
        });
        let finalVideoUrl = serveUrl;
        let finalStatus = 'processing';

        // 3. Esperar a que termine la persistencia en Cloudflare R2 (máx. 42 intentos = ~126s)
        const waitForR2 = body.wait !== false;
        if (waitForR2) {
            const maxPolls = 42;
            for (let p = 0; p < maxPolls; p++) {
                await new Promise(r => setTimeout(r, 3000));
                try {
                    const stResp = await fetch(`${creds.serverUrl}/api/status/${jobId}`, {
                        headers: {
                            'Authorization': `Bearer ${creds.apiKey}`,
                            'X-Api-Key': creds.apiKey
                        }
                    });
                    if (stResp.ok) {
                        const stData = await stResp.json();
                        if (stData.status === 'completed' && stData.video_url) {
                            finalVideoUrl = stData.video_url.startsWith('http')
                                ? stData.video_url
                                : `${creds.serverUrl}${stData.video_url}`;
                            finalStatus = 'completed';
                            break;
                        }
                        if (stData.status === 'error' || stData.status === 'cancelled') {
                            finalStatus = 'error';
                            errorsList.push(stData.error || stData.message || `Error procesando vídeo en R2 (${jobId})`);
                            break;
                        }
                    }
                } catch (_) {}
            }
        }

        writeLedger(fp, {
            project_id: jobId,
            title: itemTitle,
            status: finalStatus,
            video_url: finalVideoUrl,
            serve_url: serveUrl
        });

        createdList.push({
            project_id: jobId,
            title: itemTitle,
            status: finalStatus,
            storage_backend: 'cloudflare',
            video_url: finalVideoUrl,
            fullVideoUrl: finalVideoUrl,
            serve_url: serveUrl
        });
    }

    if (createdList.length === 0) {
        return {
            ok: false,
            linked: true,
            error: errorsList.join(' | ') || 'No se pudo subir ningún vídeo a Cloudflare R2 en Facereels.'
        };
    }

    // Sincronizar con la galería de "Mis Proyectos" de la extensión si está abierta
    if (pickActiveClient() && createdList.length > 0) {
        try {
            await sendCommandToExtension('sync_uploaded_facereels_projects', {
                created: createdList,
                serverUrl: creds.serverUrl
            }, 5000);
        } catch (_) {}
    }

    return {
        ok: true,
        linked: true,
        serverUrl: creds.serverUrl,
        credentialSource: creds.source,
        uploadedCount: createdList.length,
        uploadedFiles: targetFiles,
        created: createdList,
        errors: errorsList,
        message: `✅ ${createdList.length} vídeo(s) MP4 subido(s) y persistido(s) en Cloudflare R2 en "Mis Proyectos" de tu app de Facereels.`
    };
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            try {
                const raw = Buffer.concat(chunks).toString('utf8');
                resolve(raw ? JSON.parse(raw) : {});
            } catch (e) {
                reject(e);
            }
        });
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);

    try {
        if (req.method === 'GET' && urlObj.pathname === '/status') {
            const connectedRoles = Array.from(clients).map(c => ({ role: c.role, connectedAt: c.connectedAt }));
            const profiles = listChromeProfiles();
            const configuredAccount = process.env.account || process.env.ACCOUNT || null;
            const matchedProfile = findChromeProfile(configuredAccount);

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                server: 'flow-veo3-mcp',
                port: PORT,
                extensionConnected: clients.size > 0,
                orchestratorConnected: connectedRoles.some(c => c.role === 'orchestrator'),
                backgroundConnected: connectedRoles.some(c => c.role === 'background'),
                configuredAccount,
                matchedProfile,
                detectedChromeProfiles: profiles.length,
                clients: connectedRoles,
                recentEvents: recentEvents.slice(-20)
            }));
            return;
        }

        if (req.method === 'GET' && urlObj.pathname === '/list-accounts') {
            const profiles = listChromeProfiles();
            const configuredAccount = process.env.account || process.env.ACCOUNT || null;
            const matchedProfile = findChromeProfile(configuredAccount);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                configuredAccount,
                matchedProfile,
                profiles: profiles.map(p => ({
                    ...p,
                    isActive: matchedProfile ? matchedProfile.directory === p.directory : p.isDefault
                }))
            }));
            return;
        }

        if (req.method === 'GET' && urlObj.pathname === '/list-models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                imageGenerators: [
                    {
                        id: 'flow',
                        name: '🌊 Google Flow (Imagen 3)',
                        aspectRatios: ['9:16', '16:9', '1:1', '4:3', '3:4'],
                        supportsIngredients: true,
                        description: 'Generador de imágenes de alta fidelidad cinematográfica en Google Flow con soporte de etiquetas @Tag para personajes consistentes.'
                    },
                    {
                        id: 'gemini',
                        name: '✨ Google Gemini (Imagen 3)',
                        aspectRatios: ['9:16', '16:9', '1:1', '4:3', '3:4'],
                        supportsIngredients: true,
                        description: 'Generador de imágenes en el chat multimodal de Google Gemini con adjuntos de referencia visual.'
                    },
                    {
                        id: 'google_images',
                        name: '🍌 Google Nano Banana / Search Images',
                        aspectRatios: ['9:16', '16:9', '1:1'],
                        supportsIngredients: false,
                        description: 'Búsqueda e inyección de imágenes de referencia rápida.'
                    },
                    {
                        id: 'vids',
                        name: '🎞️ Google Vids (Diapositivas e Imágenes)',
                        aspectRatios: ['9:16', '16:9'],
                        supportsIngredients: true,
                        description: 'Generación de fondos y fotogramas dentro de Google Vids.'
                    }
                ],
                videoGenerators: [
                    {
                        id: 'flow',
                        name: '🌊 Google Flow (Veo 3)',
                        modelFamilies: [
                            { id: 'Omni 1.1 Flash', name: '✨ Omni 1.1 Flash', desc: 'Recomendado oficial Google Flow' },
                            { id: 'Veo 3.1 Fast', name: '⚡ Veo 3.1 Fast', desc: 'Generación rápida 720p' },
                            { id: 'Veo 3 Quality', name: '💎 Veo 3 Quality', desc: 'Máxima fidelidad cinematográfica' }
                        ],
                        modes: [
                            { id: 'ingredients', name: 'Ingredientes (@personaje, @locacion)', desc: 'Genera vídeo directamente usando texto e ingredientes/personajes sin requerir imagen base previa.' },
                            { id: 'frames', name: 'Fotogramas (Image-to-Video)', desc: 'Anima una imagen o fotograma base previo.' }
                        ],
                        aspectRatios: ['9:16', '16:9', '1:1'],
                        durations: ['4s', '8s'],
                        resolutions: ['360p', '720p'],
                        outputsCount: ['x1', 'x2', 'x4'],
                        supportsIngredients: true
                    },
                    {
                        id: 'gemini_omni',
                        name: '✨ Google Gemini (Omni Video / Veo)',
                        modes: [
                            { id: 'ingredients', name: 'Multimodal con ingredientes adjuntos' },
                            { id: 'direct', name: 'Prompt directo' }
                        ],
                        aspectRatios: ['9:16', '16:9', '1:1'],
                        durations: ['4s', '8s'],
                        supportsIngredients: true
                    },
                    {
                        id: 'vids',
                        name: '🎞️ Google Vids (Veo 3)',
                        modes: [
                            { id: 'ingredients', name: 'Ingredientes de personajes en línea de tiempo' },
                            { id: 'voiceover_sync', name: 'Sincronización con narrador' }
                        ],
                        aspectRatios: ['9:16', '16:9'],
                        durations: ['4s', '8s'],
                        supportsIngredients: true
                    }
                ]
            }));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/launch-chrome') {
            const body = await readJsonBody(req);
            const { account = null, targetApp = 'flow' } = body;
            const urlMap = {
                flow: 'https://labs.google.com/flow',
                gemini: 'https://gemini.google.com',
                vids: 'https://vids.google.com'
            };
            const targetUrl = urlMap[targetApp] || 'https://labs.google.com/flow';
            const extDir = path.resolve(WORKSPACE_ROOT, 'extension para flow-veo3');
            const result = launchChromeForProfile({
                account: account || process.env.account || process.env.ACCOUNT,
                targetUrl,
                extensionPath: fs.existsSync(extDir) ? extDir : null
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, ...result }));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/master-prompt') {
            const body = await readJsonBody(req);
            const result = await generateMasterPromptLocally(body, sendCommandToExtension);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
            return;
        }

        
        if (req.method === 'POST' && urlObj.pathname === '/generate-music') {
            const body = await readJsonBody(req);
            const result = await sendCommandToExtension('generate_music', body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result }));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/launch-app') {
            const body = await readJsonBody(req);
            const result = await sendCommandToExtension('launch_app', body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result }));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/generate-image') {
            const body = await readJsonBody(req);
            let result;
            try {
                result = await sendCommandToExtension('generate_image', body);
            } catch (err) {
                if (String(err?.message || '').includes('Comando MCP desconocido')) {
                    const ratio = body.aspectRatio || '16:9';
                    const finalPrompt = body.style ? `${body.prompt}, ${body.style}` : body.prompt;
                    const miniSb = {
                        titulo_proyecto: 'Imagen Standalone Flow',
                        formato: ratio,
                        personajes: Array.isArray(body.ingredients)
                            ? body.ingredients.filter(i => typeof i === 'object' && i).map(i => ({
                                tag: i.tag || `@${i.name || 'ing'}`,
                                nombre: i.name || i.tag || 'Ingrediente',
                                prompt: i.description || i.prompt || '',
                                src: i.image || null
                            }))
                            : [],
                        hero_assets: [],
                        escenas: [{
                            numero: 1,
                            prompt: finalPrompt,
                            aspectRatio: ratio
                        }]
                    };
                    await sendCommandToExtension('inject_storyboard', {
                        storyboard: miniSb,
                        settings: {
                            aspectRatio: ratio,
                            imageGeneratorSource: body.engine || 'flow',
                            sceneCount: 1
                        }
                    });
                    result = await sendCommandToExtension('regenerate_scene_image', {
                        sceneIndex: 0,
                        customPrompt: finalPrompt
                    });
                    try {
                        const exported = await sendCommandToExtension('export_assets', {});
                        const img0 = (exported?.images || []).find(im => Number(im.index) === 0);
                        if (img0?.src) result.src = result.src || img0.src;
                    } catch (_) {}
                } else {
                    throw err;
                }
            }
            const savedInfo = await saveStandaloneMediaToDisk({
                base64Data: result?.base64Data,
                src: result?.src,
                outputPath: body.outputPath,
                defaultExt: 'png',
                prefix: 'img'
            });
            if (result && typeof result === 'object') {
                delete result.base64Data;
                if (savedInfo) {
                    result.savedFilePath = savedInfo.savedFilePath;
                    result.sizeBytes = savedInfo.sizeBytes;
                }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: Boolean(result?.ok !== false), result }));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/generate-video') {
            const body = await readJsonBody(req);
            let result;
            try {
                result = await sendCommandToExtension('generate_video', body);
            } catch (err) {
                if (String(err?.message || '').includes('Comando MCP desconocido')) {
                    const ratio = body.aspectRatio || '9:16';
                    const dur = body.duration || '8s';
                    const targetIdx = Number(body.sceneIndex || 0);
                    const reuseExistingImage = body.videoMode === 'frames' || Boolean(body.baseImage) || Boolean(body.useExistingSceneImage);

                    if (!reuseExistingImage) {
                        const miniSb = {
                            titulo_proyecto: 'Video Standalone Flow',
                            formato: ratio,
                            personajes: Array.isArray(body.ingredients)
                                ? body.ingredients.filter(i => typeof i === 'object' && i).map(i => ({
                                    tag: i.tag || `@${i.name || 'ing'}`,
                                    nombre: i.name || i.tag || 'Ingrediente',
                                    prompt: i.description || i.prompt || '',
                                    src: i.image || null
                                }))
                                : [],
                            hero_assets: [],
                            escenas: [
                                {
                                    numero: 1,
                                    prompt: body.prompt,
                                    animPrompt: `escena-1: ${body.prompt}`,
                                    aspectRatio: ratio,
                                    duration: dur,
                                    duracion_seg: parseInt(dur, 10) || 8
                                },
                                {
                                    numero: 999,
                                    prompt: '__MCP_SENTINEL_NO_AUTO_RENDER__',
                                    animPrompt: '__MCP_SENTINEL_NO_AUTO_RENDER__',
                                    aspectRatio: ratio,
                                    duration: dur,
                                    duracion_seg: parseInt(dur, 10) || 8
                                }
                            ]
                        };
                        await sendCommandToExtension('inject_storyboard', {
                            storyboard: miniSb,
                            settings: {
                                aspectRatio: ratio,
                                videoGeneratorSource: body.engine || 'flow',
                                directVideoChars: true,
                                sceneCount: 1,
                                duration: parseInt(dur, 10) || 8
                            }
                        });
                    } else {
                        await sendCommandToExtension('autoconfig_project', {
                            aspectRatio: ratio,
                            videoGeneratorSource: body.engine || 'flow',
                            directVideoChars: false,
                            duration: parseInt(dur, 10) || 8
                        });
                    }
                    result = await sendCommandToExtension('regenerate_scene_video', {
                        sceneIndex: targetIdx,
                        customAnimPrompt: `escena-${targetIdx + 1}: ${body.prompt}`
                    });
                    try {
                        const exported = await sendCommandToExtension('export_assets', {});
                        const vid0 = (exported?.videos || []).find(v => Number(v.index) === targetIdx);
                        if (vid0) {
                            result.base64Data = vid0.base64Data || result.base64Data;
                            result.downloadedFilename = vid0.downloadedFilename || result.downloadedFilename;
                            result.src = result.src || vid0.src;
                        }
                    } catch (_) {}
                } else {
                    throw err;
                }
            }
            const savedInfo = await saveStandaloneMediaToDisk({
                base64Data: result?.base64Data,
                src: result?.src,
                downloadedFilename: result?.downloadedFilename,
                outputPath: body.outputPath,
                defaultExt: 'mp4',
                prefix: 'video'
            });
            if (result && typeof result === 'object') {
                delete result.base64Data;
                if (savedInfo) {
                    result.savedFilePath = savedInfo.savedFilePath;
                    result.sizeBytes = savedInfo.sizeBytes;
                }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: Boolean(result?.ok !== false), result }));
            return;
        }

        if (req.method === 'POST' && (urlObj.pathname === '/generate-videos-batch' || urlObj.pathname === '/generate-video-batch')) {
            const body = await readJsonBody(req);
            let result;
            try {
                result = await sendCommandToExtension('generate_videos_batch', body, 1800000);
            } catch (err) {
                if (String(err?.message || '').includes('Comando MCP desconocido')) {
                    const scenes = Array.isArray(body.scenes) ? body.scenes : [];
                    const ratio = body.aspectRatio || '16:9';
                    const dur = body.duration || '8s';
                    const videoChain = Boolean(body.videoChain);
                    const batchSb = {
                        titulo_proyecto: 'Batch Standalone Flow',
                        formato: ratio,
                        personajes: [],
                        hero_assets: [],
                        escenas: [
                            ...scenes.map((sc, idx) => ({
                                numero: idx + 1,
                                prompt: sc.prompt || '',
                                animPrompt: `escena-${idx + 1}: ${sc.prompt || ''}`,
                                aspectRatio: sc.aspectRatio || ratio,
                                duration: sc.duration || dur,
                                duracion_seg: parseInt(sc.duration || dur, 10) || 8
                            })),
                            {
                                numero: 999,
                                prompt: '__MCP_SENTINEL_NO_AUTO_RENDER__',
                                animPrompt: '__MCP_SENTINEL_NO_AUTO_RENDER__',
                                aspectRatio: ratio,
                                duration: dur,
                                duracion_seg: parseInt(dur, 10) || 8
                            }
                        ]
                    };
                    await sendCommandToExtension('inject_storyboard', {
                        storyboard: batchSb,
                        settings: {
                            aspectRatio: ratio,
                            videoGeneratorSource: body.engine || 'flow',
                            directVideoChars: true,
                            videoChain,
                            sceneCount: scenes.length + 1,
                            duration: parseInt(dur, 10) || 8
                        }
                    });
                    // Restaurar los UUIDs de todos los ingredientes registrados en charImages y currentStoryboard después de inject_storyboard
                    try {
                        const regPath = path.join(__dirname, 'flow-lite-mcp', 'registry.json');
                        const localRegPath = path.resolve(WORKSPACE_ROOT, 'flow-lite-mcp', 'registry.json');
                        const targetReg = fs.existsSync(localRegPath) ? localRegPath : (fs.existsSync(regPath) ? regPath : null);
                        if (targetReg) {
                            const regData = JSON.parse(fs.readFileSync(targetReg, 'utf8'));
                            const ings = regData.ingredients || {};
                            for (const [tagKey, ingVal] of Object.entries(ings)) {
                                if (ingVal && ingVal.uuid) {
                                    await sendCommandToExtension('add_ingredient', {
                                        tag: tagKey,
                                        name: ingVal.name || tagKey.replace(/^@+/, ''),
                                        type: ingVal.type || 'character',
                                        description: ingVal.prompt || '',
                                        image: ingVal.uuid,
                                        generateInFlow: false
                                    });
                                }
                            }
                        }
                    } catch (_) {}
                    const videosOut = new Array(scenes.length);
                    if (videoChain) {
                        for (let i = 0; i < scenes.length; i++) {
                            const r = await sendCommandToExtension('regenerate_scene_video', {
                                sceneIndex: i,
                                customAnimPrompt: `escena-${i + 1}: ${scenes[i].prompt}`
                            }, 900000);
                            videosOut[i] = { ...r, sceneIndex: i, sceneNumber: i + 1 };
                        }
                    } else {
                        const tasks = scenes.map((sc, i) => (async () => {
                            if (i > 0) await new Promise(resDelay => setTimeout(resDelay, i * 4000));
                            const r = await sendCommandToExtension('regenerate_scene_video', {
                                sceneIndex: i,
                                customAnimPrompt: `escena-${i + 1}: ${sc.prompt}`
                            }, 1200000);
                            videosOut[i] = { ...r, sceneIndex: i, sceneNumber: i + 1 };
                        })());
                        await Promise.all(tasks);
                    }
                    try {
                        const exported = await sendCommandToExtension('export_assets', {});
                        for (let i = 0; i < videosOut.length; i++) {
                            const vidMatch = (exported?.videos || []).find(v => Number(v.index) === i);
                            if (vidMatch && videosOut[i]) {
                                videosOut[i].base64Data = vidMatch.base64Data || videosOut[i].base64Data;
                                videosOut[i].downloadedFilename = vidMatch.downloadedFilename || videosOut[i].downloadedFilename;
                                videosOut[i].src = videosOut[i].src || vidMatch.src;
                                videosOut[i].uuid = videosOut[i].uuid || vidMatch.uuid;
                            }
                        }
                    } catch (_) {}
                    result = { ok: true, count: videosOut.length, videoChain, videos: videosOut };
                } else {
                    throw err;
                }
            }
            const videos = Array.isArray(result?.videos) ? result.videos : [];
            const outputDir = body.outputDir ? path.resolve(WORKSPACE_ROOT, body.outputDir) : path.resolve(WORKSPACE_ROOT, 'workspace-assets', 'standalone');
            fs.mkdirSync(outputDir, { recursive: true });

            for (let i = 0; i < videos.length; i++) {
                const v = videos[i];
                const scInput = body.scenes?.[i] || {};
                const targetOut = scInput.outputPath || path.join(outputDir, `escena_${String(i + 1).padStart(2, '0')}.mp4`);
                const savedInfo = await saveStandaloneMediaToDisk({
                    base64Data: v?.base64Data,
                    src: v?.src,
                    downloadedFilename: v?.downloadedFilename,
                    outputPath: targetOut,
                    defaultExt: 'mp4',
                    prefix: `escena_${i + 1}`
                });
                if (v && typeof v === 'object') {
                    delete v.base64Data;
                    if (savedInfo) {
                        v.savedFilePath = savedInfo.savedFilePath;
                        v.sizeBytes = savedInfo.sizeBytes;
                    }
                }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: Boolean(result?.ok !== false), result }));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/add-ingredient') {
            const body = await readJsonBody(req);
            let result = await sendCommandToExtension('add_ingredient', body);
            // Solo usar fallback si add_ingredient NO falló por políticas/error explícito y la extensión es antigua y no generó UUID
            if (result?.ok !== false && !result?.uuid && (body.generateInFlow || (!body.image && body.description)) && body.description) {
                const rawTag = String(body.tag || body.name || 'ingrediente').replace(/^@+/, '').trim();
                const cleanTag = `@${rawTag}`;
                const ratio = body.aspectRatio || (body.type === 'location' || body.type === 'prop' || body.type === 'object' ? '16:9' : '9:16');
                const imgPrompt = `${cleanTag} — ${body.description}`;
                let imgRes;
                try {
                    imgRes = await sendCommandToExtension('generate_image', {
                        prompt: imgPrompt,
                        engine: 'flow',
                        aspectRatio: ratio,
                        sceneIndex: 0
                    });
                } catch (errImg) {
                    if (String(errImg?.message || '').includes('Comando MCP desconocido')) {
                        const miniSb = {
                            titulo_proyecto: 'Ingrediente Standalone Flow',
                            formato: ratio,
                            personajes: [],
                            hero_assets: [],
                            escenas: [
                                { numero: 1, prompt: imgPrompt, aspectRatio: ratio },
                                { numero: 999, prompt: '__MCP_SENTINEL_NO_AUTO_RENDER__', aspectRatio: ratio }
                            ]
                        };
                        await sendCommandToExtension('inject_storyboard', {
                            storyboard: miniSb,
                            settings: { aspectRatio: ratio, imageGeneratorSource: 'flow', sceneCount: 2 }
                        });
                        imgRes = await sendCommandToExtension('regenerate_scene_image', {
                            sceneIndex: 0,
                            customPrompt: imgPrompt
                        });
                    } else {
                        throw errImg;
                    }
                }
                if (imgRes?.ok === false) {
                    result = {
                        ...result,
                        ...imgRes,
                        tag: cleanTag
                    };
                } else if (imgRes?.uuid || imgRes?.src) {
                    const updatedIng = await sendCommandToExtension('add_ingredient', {
                        ...body,
                        uuid: imgRes.uuid || null,
                        image: imgRes.uuid || imgRes.base64Data || imgRes.src || null,
                        generateInFlow: false
                    });
                    result = {
                        ...updatedIng,
                        uuid: imgRes.uuid || updatedIng?.uuid || null,
                        src: imgRes.src || updatedIng?.src || null,
                        base64Data: imgRes.base64Data || updatedIng?.base64Data || null,
                        hasImage: true
                    };
                }
            }
            const savedInfo = await saveStandaloneMediaToDisk({
                base64Data: result?.base64Data,
                src: result?.src,
                outputPath: body.outputPath,
                defaultExt: 'png',
                prefix: `ingredient_${String(body.tag || body.name || 'item').replace(/[^a-zA-Z0-9_-]/g, '')}`
            });
            if (result && typeof result === 'object') {
                delete result.base64Data;
                if (savedInfo) {
                    result.savedFilePath = savedInfo.savedFilePath;
                    result.sizeBytes = savedInfo.sizeBytes;
                }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: Boolean(result?.ok !== false), result }));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/add-ingredients-batch') {
            const body = await readJsonBody(req);
            let result;
            try {
                result = await sendCommandToExtension('add_ingredients_batch', body, 1200000);
            } catch (errBatch) {
                if (String(errBatch?.message || '').includes('Comando MCP desconocido')) {
                    const rawItems = Array.isArray(body.ingredients) ? body.ingredients : [];
                    const tasks = rawItems.map((it) => sendCommandToExtension('add_ingredient', it, 900000));
                    const itemsRes = await Promise.all(tasks);
                    const failedIngredients = itemsRes.filter((r) => !r || r.ok === false);
                    result = {
                        ok: failedIngredients.length === 0,
                        requiresAgentReformulation: failedIngredients.length > 0,
                        total: rawItems.length,
                        completedCount: itemsRes.filter((r) => r && r.ok !== false).length,
                        failedCount: failedIngredients.length,
                        ingredients: itemsRes,
                        failedIngredients,
                        timelineEvents: []
                    };
                } else {
                    throw errBatch;
                }
            }
            const items = Array.isArray(result?.ingredients) ? result.ingredients : [];
            const outputDir = body.outputDir ? path.resolve(WORKSPACE_ROOT, body.outputDir) : path.resolve(WORKSPACE_ROOT, 'workspace-assets', 'standalone');
            fs.mkdirSync(outputDir, { recursive: true });
            for (let i = 0; i < items.length; i++) {
                const it = items[i];
                if (!it || typeof it !== 'object') continue;
                const cleanName = String(it.tag || it.name || `personaje_${i + 1}`).replace(/^@+/, '').replace(/[^a-zA-Z0-9_-]/g, '');
                const savedInfo = await saveStandaloneMediaToDisk({
                    base64Data: it.base64Data,
                    src: it.src,
                    outputPath: body.ingredients?.[i]?.outputPath || path.join(outputDir, `${cleanName}.png`),
                    defaultExt: 'png',
                    prefix: `ingredient_${cleanName}`
                });
                delete it.base64Data;
                if (savedInfo) {
                    it.savedFilePath = savedInfo.savedFilePath;
                    it.sizeBytes = savedInfo.sizeBytes;
                }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: Boolean(result?.ok !== false), result }));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/generate-image-batch') {
            const body = await readJsonBody(req);
            let result;
            try {
                result = await sendCommandToExtension('generate_images_batch', body, 1200000);
            } catch (errBatch) {
                if (String(errBatch?.message || '').includes('Comando MCP desconocido')) {
                    const rawImages = Array.isArray(body.images) ? body.images : [];
                    const tasks = rawImages.map((im, idx) => sendCommandToExtension('generate_image', {
                        engine: body.engine || 'flow',
                        aspectRatio: body.aspectRatio || '16:9',
                        sceneIndex: idx,
                        ...(typeof im === 'string' ? { prompt: im } : im)
                    }, 900000));
                    const imgsRes = await Promise.all(tasks);
                    const failedImages = imgsRes.filter((r) => !r || r.ok === false);
                    result = {
                        ok: failedImages.length === 0,
                        requiresAgentReformulation: failedImages.length > 0,
                        total: rawImages.length,
                        completedCount: imgsRes.filter((r) => r && r.ok !== false).length,
                        failedCount: failedImages.length,
                        images: imgsRes,
                        failedImages,
                        timelineEvents: []
                    };
                } else {
                    throw errBatch;
                }
            }
            const imgs = Array.isArray(result?.images) ? result.images : [];
            const outputDir = body.outputDir ? path.resolve(WORKSPACE_ROOT, body.outputDir) : path.resolve(WORKSPACE_ROOT, 'workspace-assets', 'standalone');
            fs.mkdirSync(outputDir, { recursive: true });
            for (let i = 0; i < imgs.length; i++) {
                const im = imgs[i];
                if (!im || typeof im !== 'object') continue;
                const savedInfo = await saveStandaloneMediaToDisk({
                    base64Data: im.base64Data,
                    src: im.src,
                    outputPath: body.images?.[i]?.outputPath || path.join(outputDir, `img_${String(i + 1).padStart(2, '0')}.png`),
                    defaultExt: 'png',
                    prefix: `img_${i + 1}`
                });
                delete im.base64Data;
                if (savedInfo) {
                    im.savedFilePath = savedInfo.savedFilePath;
                    im.sizeBytes = savedInfo.sizeBytes;
                }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: Boolean(result?.ok !== false), result }));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/generate-voiceover') {
            const body = await readJsonBody(req);
            const result = await generateStandaloneVoiceover(body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result }));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/command') {
            const body = await readJsonBody(req);
            const { command, params = {}, timeoutMs = 1200000 } = body;
            if (!command) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Falta el campo "command".' }));
                return;
            }
            const result = await sendCommandToExtension(command, params, timeoutMs);

            if (command === 'run_full_pipeline' && result && result.ok) {
                try {
                    const exportedDisk = await exportAndSaveAssetsToDisk({
                        projectSlug: params.projectSlug || 'proyecto-actual',
                        editorMode: 'native',
                        overwriteOriginals: true
                    });
                    const finalVideoInfo = await resolveFinalRenderedVideoOnDisk({
                        outDir: exportedDisk.outputDirectory,
                        savedVideos: exportedDisk.savedVideos,
                        nativeRenderResult: result.nativeRenderResult
                    });
                    result.savedAssets = exportedDisk;
                    result.finalRenderedVideo = finalVideoInfo;
                } catch (autoSaveErr) {
                    result.autoSaveWarning = autoSaveErr?.message || String(autoSaveErr);
                }
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result }));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/export-to-disk') {
            const body = await readJsonBody(req);
            const result = await exportAndSaveAssetsToDisk(body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/render-edited-in-cloud') {
            const body = await readJsonBody(req);
            const {
                projectSlug = 'proyecto-actual',
                editedScenes = [],
                editorMode = 'hyperframes',
                title = null
            } = body;

            const preparedScenes = [];
            for (const item of editedScenes) {
                const idx = Number(item.sceneIndex ?? item.index ?? 0);
                const filePath = path.resolve(WORKSPACE_ROOT, item.filePath || '');
                if (!fs.existsSync(filePath)) {
                    throw new Error(`No existe el vídeo editado en disco: ${filePath}`);
                }
                const buf = fs.readFileSync(filePath);
                const b64 = `data:video/mp4;base64,${buf.toString('base64')}`;
                preparedScenes.push({
                    index: idx,
                    base64Data: b64,
                    editorMode
                });
            }

            const extRes = await sendCommandToExtension('upload_edited_videos_and_render', {
                editedScenes: preparedScenes,
                title
            }, 900000);

            const outDir = path.join(ASSETS_ROOT, String(projectSlug).toLowerCase().replace(/[^a-z0-9-_]+/g, '-'));
            const finalVideoInfo = await resolveFinalRenderedVideoOnDisk({
                outDir,
                savedVideos: editedScenes.map((s, i) => ({
                    sceneNumber: Number(s.sceneIndex ?? s.index ?? i) + 1,
                    path: path.resolve(WORKSPACE_ROOT, s.filePath)
                })),
                nativeRenderResult: extRes?.cloudRenderResult
            });

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                cloudRenderResult: extRes?.cloudRenderResult || null,
                finalRenderedVideo: finalVideoInfo
            }));
            return;
        }

        if (req.method === 'POST' && urlObj.pathname === '/upload-to-facereels') {
            const body = await readJsonBody(req);
            const result = await uploadVideosToFacereelsProjects(body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
            return;
        }

        if (req.method === 'GET' && urlObj.pathname === '/facereels-status') {
            const creds = await resolveFacereelsCredentials();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                isLinked: creds.isLinked,
                serverUrl: creds.serverUrl,
                source: creds.source,
                apiKeyPreview: creds.apiKey ? `${creds.apiKey.slice(0, 7)}...${creds.apiKey.slice(-4)}` : null
            }));
            return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Ruta no encontrada' }));
    } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
    }
});

server.on('upgrade', (req, socket) => {
    socket.setTimeout(0);
    socket.setKeepAlive(true, 10000);
    const key = req.headers['sec-websocket-key'];
    if (!key) {
        socket.destroy();
        return;
    }
    const acceptKey = crypto
        .createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');

    socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
    );

    const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);
    const role = urlObj.searchParams.get('role') || 'extension';
    attachWebSocketClient(socket, role);
});

server.listen(PORT, HOST, () => {
    console.log(`🚀 [flow-veo3-mcp] Servidor activo en http://${HOST}:${PORT} y ws://${HOST}:${PORT}/ws`);
});
