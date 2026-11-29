#!/usr/bin/env node
// flow-lite-mcp/mcp-stdio.js
// MCP Ultraligero y Directo para Google Flow, Gemini y Google Vids (Imágenes, Vídeos con Ingredientes/Frames, UUIDs, Música y Voz)

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    isCdpAvailable,
    getOrOpenWebTab,
    cdpScanFlowUuids,
    cdpConfigureWeb,
    cdpRegisterIngredient,
    cdpRegisterIngredientsBatch,
    cdpGenerateImage,
    cdpGenerateImageBatch,
    cdpGenerateVideo,
    cdpGenerateVideoBatch
} from './cdpEngine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REGISTRY_PATH = path.join(__dirname, 'registry.json');
const BRIDGE_URL = process.env.FLOW_MCP_URL || 'http://127.0.0.1:3847';

// ── GESTOR DE MEMORIA PERSISTENTE DE UUIDs Y ASSETS (registry.json) ──────────
export function loadRegistry() {
    try {
        if (fs.existsSync(REGISTRY_PATH)) {
            return JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
        }
    } catch (_) {}
    return { lastImageUuid: null, lastVideoUuid: null, assets: [] };
}

export function saveRegistry(reg) {
    try {
        fs.writeFileSync(REGISTRY_PATH, JSON.stringify(reg, null, 2), 'utf8');
    } catch (_) {}
}

export function recordAssetInRegistry(entry) {
    if (!entry) return null;
    const reg = loadRegistry();
    if (!Array.isArray(reg.assets)) reg.assets = [];

    const rawUuid = entry.uuid && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(entry.uuid)) ? String(entry.uuid) : null;
    const uuid = rawUuid || null;
    const tag = entry.tag ? (String(entry.tag).startsWith('@') ? String(entry.tag) : `@${entry.tag}`) : null;

    if (uuid && entry.type === 'image') reg.lastImageUuid = uuid;
    if (uuid && entry.type === 'video') reg.lastVideoUuid = uuid;

    const existingIdx = reg.assets.findIndex(a =>
        (uuid && a.uuid === uuid) ||
        (tag && a.tag && a.tag.toLowerCase() === tag.toLowerCase()) ||
        (entry.savedFilePath && a.savedFilePath === entry.savedFilePath)
    );

    const prev = existingIdx >= 0 ? reg.assets[existingIdx] : {};
    const record = {
        uuid: uuid || prev.uuid || null,
        tag: tag || prev.tag || `@asset_${reg.assets.length + 1}`,
        name: entry.name || prev.name || (tag ? tag.slice(1) : `asset_${reg.assets.length + 1}`),
        type: entry.type || prev.type || 'image',
        engine: entry.engine || prev.engine || 'flow',
        aspectRatio: entry.aspectRatio || prev.aspectRatio || '16:9',
        duration: entry.duration || prev.duration || null,
        videoMode: entry.videoMode || prev.videoMode || null,
        startFrameUuid: entry.startFrameUuid || prev.startFrameUuid || null,
        endFrameUuid: entry.endFrameUuid || prev.endFrameUuid || null,
        prompt: entry.prompt || prev.prompt || '',
        src: entry.src || prev.src || null,
        savedFilePath: entry.savedFilePath || prev.savedFilePath || null,
        createdAt: prev.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };

    if (existingIdx >= 0) {
        reg.assets[existingIdx] = { ...reg.assets[existingIdx], ...record };
    } else {
        reg.assets.unshift(record);
    }
    saveRegistry(reg);
    return record;
}

export function resolveAssetReference(ref) {
    if (!ref) return null;
    if (typeof ref === 'object' && (ref.uuid || ref.image || ref.src)) return ref;
    const str = String(ref).trim();
    const uuidMatch = str.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (uuidMatch) return uuidMatch[0];

    const reg = loadRegistry();
    const lower = str.toLowerCase();
    if (lower === 'last' || lower === 'last_image' || lower === 'ultima_imagen') {
        if (reg.lastImageUuid) return reg.lastImageUuid;
        const firstImg = (reg.assets || []).find(a => a.type === 'image' && a.uuid);
        return firstImg?.uuid || str;
    }
    if (lower === 'last_video' || lower === 'ultimo_video') {
        if (reg.lastVideoUuid) return reg.lastVideoUuid;
        const firstVid = (reg.assets || []).find(a => a.type === 'video' && a.uuid);
        return firstVid?.uuid || str;
    }

    const cleanTag = lower.startsWith('@') ? lower : `@${lower}`;
    const found = (reg.assets || []).find(a =>
        (a.tag && a.tag.toLowerCase() === cleanTag) ||
        (a.name && a.name.toLowerCase() === lower.replace(/^@/, ''))
    );
    if (found?.uuid) return found.uuid;
    if (found?.savedFilePath) return found.savedFilePath;
    return str;
}

// ── SUBIDA DIRECTA STANDALONE A FACEREELS APP (SIN DEPENDER DE EXTENSIÓN NI DE SERVER.JS) ──
async function directUploadToFacereels(body = {}) {
    let apiKey = String(body.apiKey || process.env.FACEREELS_API_KEY || '').trim();
    let serverUrl = String(body.serverUrl || process.env.FACEREELS_SERVER_URL || 'https://app-facereels-482206611965.us-central1.run.app').trim().replace(/\/+$/, '');

    if (!apiKey) {
        const spPath = path.join(os.homedir(), '.social-publisher-mcp.json');
        if (fs.existsSync(spPath)) {
            try {
                const spCfg = JSON.parse(fs.readFileSync(spPath, 'utf8'));
                if (spCfg.apiKey && String(spCfg.apiKey).startsWith('fr_')) {
                    apiKey = String(spCfg.apiKey).trim();
                }
                if (spCfg.serverUrl) {
                    serverUrl = String(spCfg.serverUrl).trim().replace(/\/+$/, '');
                }
            } catch (_) {}
        }
    }

    if (!apiKey || !apiKey.startsWith('fr_')) {
        return {
            ok: false,
            linked: false,
            error: '❌ La cuenta de Facereels NO está vinculada. Pasa tu API Key (fr_...) en el parámetro "apiKey" o vincúlala en ~/.social-publisher-mcp.json.'
        };
    }

    const reg = loadRegistry();
    const resolveVideoPath = (input) => {
        if (!input) return null;
        const clean = String(input).trim();
        if (clean === 'last_video' || clean === 'last') {
            const vid = (reg.assets || []).find(a => a.type === 'video' && a.savedFilePath && fs.existsSync(a.savedFilePath));
            if (vid) return vid.savedFilePath;
        }
        const tagKey = clean.startsWith('@') ? clean.toLowerCase() : `@${clean.toLowerCase()}`;
        const byTag = (reg.assets || []).find(a => a.tag && a.tag.toLowerCase() === tagKey && a.savedFilePath && fs.existsSync(a.savedFilePath));
        if (byTag) return byTag.savedFilePath;
        const abs = path.isAbsolute(clean) ? clean : path.resolve(process.cwd(), clean);
        if (fs.existsSync(abs)) return abs;
        return null;
    };

    const targetFiles = [];
    if (Array.isArray(body.videoPaths)) {
        for (const vp of body.videoPaths) {
            const r = resolveVideoPath(vp);
            if (r) targetFiles.push(r);
        }
    }
    if (body.videoPath) {
        const r = resolveVideoPath(body.videoPath);
        if (r && !targetFiles.includes(r)) targetFiles.push(r);
    }
    if (targetFiles.length === 0) {
        const last = resolveVideoPath('last_video');
        if (last) targetFiles.push(last);
    }

    if (targetFiles.length === 0) {
        return {
            ok: false,
            linked: true,
            error: 'No se encontraron archivos .mp4 generados para subir a Facereels. Indica la ruta en "videoPath".'
        };
    }

    const UPLOAD_LEDGER_PATH = path.join(os.homedir(), '.facereels-mcp-uploads.json');
    const computeFileFingerprint = (absPath, titleStr, srvUrl) => {
        const stat = fs.statSync(absPath);
        const fd = fs.openSync(absPath, 'r');
        try {
            const sampleSize = Math.min(65536, stat.size);
            const head = Buffer.alloc(sampleSize);
            fs.readSync(fd, head, 0, sampleSize, 0);
            const tail = Buffer.alloc(sampleSize);
            fs.readSync(fd, tail, 0, sampleSize, Math.max(0, stat.size - sampleSize));
            return crypto.createHash('sha256')
                .update(`${srvUrl}|${titleStr.toLowerCase()}|${stat.size}|`)
                .update(head)
                .update(tail)
                .digest('hex');
        } finally {
            fs.closeSync(fd);
        }
    };
    const readUploadLedger = () => {
        try {
            if (fs.existsSync(UPLOAD_LEDGER_PATH)) {
                return JSON.parse(fs.readFileSync(UPLOAD_LEDGER_PATH, 'utf8'));
            }
        } catch (_) {}
        return {};
    };
    const writeUploadLedgerEntry = (fp, entry) => {
        try {
            const ledger = readUploadLedger();
            ledger[fp] = { ...entry, updatedAt: new Date().toISOString() };
            fs.writeFileSync(UPLOAD_LEDGER_PATH, JSON.stringify(ledger, null, 2), 'utf8');
        } catch (_) {}
    };

    const createdList = [];
    const errorsList = [];

    for (let idx = 0; idx < targetFiles.length; idx++) {
        const filePath = targetFiles[idx];
        const itemTitle = targetFiles.length === 1
            ? String(body.title || path.basename(filePath, path.extname(filePath))).trim()
            : `${String(body.title || path.basename(filePath, path.extname(filePath))).trim()} (${idx + 1}/${targetFiles.length})`;
        const itemDesc = String(body.description || '').trim();

        // Deduplicación compartida: evitar subir el mismo archivo más de una vez (salvo force: true)
        const fp = computeFileFingerprint(filePath, itemTitle, serverUrl);
        if (!body.force) {
            const ledger = readUploadLedger();
            const existing = ledger[fp];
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

        const fileStat = fs.statSync(filePath);
        const escenasPayload = [];
        let serveUrl = '';

        // Igual que social_upload_project: subir el MP4 original intacto si pesa <= 28 MB (preserva 100% aspecto 16:9 / 9:16 / 1:1 y FPS)
        if (fileStat.size > 28 * 1024 * 1024) {
            const tmpDir = path.join(os.tmpdir(), `fr_r2_chunks_${Date.now()}_${idx}`);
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
                    const upResp = await fetch(`${serverUrl}/api/editor/upload_video`, {
                        method: 'POST',
                        headers: { 'Authorization': `Bearer ${apiKey}`, 'X-Api-Key': apiKey },
                        body: upForm
                    });
                    const upData = await upResp.json().catch(() => ({}));
                    if (upResp.ok && upData.video_url) {
                        const cUrl = upData.video_url.startsWith('http') ? upData.video_url : `${serverUrl}${upData.video_url}`;
                        if (!serveUrl) serveUrl = cUrl;
                        escenasPayload.push({ media_url: cUrl, texto: '' });
                    }
                }
            } finally {
                try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
            }
        } else {
            const buf = fs.readFileSync(filePath);
            const fileName = path.basename(filePath).endsWith('.mp4') ? path.basename(filePath) : `${path.basename(filePath)}.mp4`;
            const upForm = new FormData();
            upForm.append('video', new Blob([buf], { type: 'video/mp4' }), fileName);
            const upResp = await fetch(`${serverUrl}/api/editor/upload_video`, {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${apiKey}`, 'X-Api-Key': apiKey },
                body: upForm
            });
            const upData = await upResp.json().catch(() => ({}));
            if (upResp.ok && upData.video_url) {
                serveUrl = upData.video_url.startsWith('http') ? upData.video_url : `${serverUrl}${upData.video_url}`;
                escenasPayload.push({ media_url: serveUrl, texto: '' });
            } else {
                errorsList.push(upData.error || upData.message || `Error en /api/editor/upload_video (HTTP ${upResp.status})`);
                continue;
            }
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
                descripcion: itemDesc,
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
                backend_url: serverUrl
            },
            escenas: escenasPayload
        };

        const createResp = await fetch(`${serverUrl}/api/render/create`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'X-Api-Key': apiKey,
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
        writeUploadLedgerEntry(fp, {
            project_id: jobId,
            title: itemTitle,
            status: 'processing',
            video_url: serveUrl,
            serve_url: serveUrl
        });

        let finalVideoUrl = serveUrl;
        let finalStatus = 'processing';

        // 3. Esperar a que termine la persistencia en Cloudflare R2 (máx. 42 intentos = ~126s para responder antes del timeout MCP)
        const waitForR2 = body.wait !== false;
        if (waitForR2) {
            const maxPolls = 42;
            for (let p = 0; p < maxPolls; p++) {
                await new Promise(r => setTimeout(r, 3000));
                try {
                    const stResp = await fetch(`${serverUrl}/api/status/${jobId}`, {
                        headers: {
                            'Authorization': `Bearer ${apiKey}`,
                            'X-Api-Key': apiKey
                        }
                    });
                    if (stResp.ok) {
                        const stData = await stResp.json();
                        if (stData.status === 'completed' && stData.video_url) {
                            finalVideoUrl = stData.video_url.startsWith('http')
                                ? stData.video_url
                                : `${serverUrl}${stData.video_url}`;
                            finalStatus = 'completed';
                            break;
                        }
                        if (stData.status === 'error' || stData.status === 'cancelled') {
                            finalStatus = 'error';
                            writeUploadLedgerEntry(fp, { project_id: jobId, title: itemTitle, status: 'error' });
                            errorsList.push(stData.error || stData.message || `Error procesando vídeo en R2 (${jobId})`);
                            break;
                        }
                    }
                } catch (_) {}
            }
        }

        writeUploadLedgerEntry(fp, {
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

    return {
        ok: true,
        linked: true,
        serverUrl,
        uploadedCount: createdList.length,
        uploadedFiles: targetFiles,
        created: createdList,
        errors: errorsList,
        message: `✅ ${createdList.length} vídeo(s) MP4 subido(s) y persistido(s) en Cloudflare R2 en "Mis Proyectos" de Facereels.`
    };
}

// ── EJECUTOR DIRECTO EN LA WEB PÚBLICA VÍA CDP (100% SIN EXTENSIÓN DE CHROME) ──
async function executeDirectWebFallback(endpoint, body = {}) {
    switch (endpoint) {
        case '/status': {
            const cdpReady = await isCdpAvailable();
            return {
                ok: true,
                mode: 'direct_public_web_cdp',
                extensionRequired: false,
                extensionConnected: false,
                cdpConnected: cdpReady
            };
        }
        case '/launch-app': {
            const tab = await getOrOpenWebTab(body?.app || 'flow', body?.activate !== false);
            return {
                ok: true,
                result: {
                    ok: true,
                    mode: 'direct_public_web_cdp',
                    extensionRequired: false,
                    app: body?.app || 'flow',
                    tabId: tab?.id || null,
                    url: tab?.url || null
                }
            };
        }
        case '/command': {
            const cmd = body?.command;
            const params = body?.params || {};
            if (cmd === 'direct_scan_flow_uuids') {
                return { ok: true, result: await cdpScanFlowUuids() };
            }
            if (cmd === 'direct_configure_web') {
                return { ok: true, result: await cdpConfigureWeb(params) };
            }
            if (cmd === 'launch_app') {
                const tab = await getOrOpenWebTab(params.app || 'flow', params.activate !== false);
                return { ok: true, result: { ok: true, app: params.app || 'flow', tabId: tab?.id, url: tab?.url } };
            }
            throw new Error(`Comando directo web no soportado: ${cmd}`);
        }
        case '/add-ingredient': {
            const r = await cdpRegisterIngredient(body || {}, {
                onCompleted: async (compRes) => {
                    if (compRes && compRes.ok && (compRes.uuid || compRes.savedFilePath)) {
                        recordAssetInRegistry({
                            uuid: compRes.uuid || null,
                            tag: compRes.tag || body?.tag,
                            name: compRes.name || body?.name || body?.tag,
                            type: 'ingredient',
                            engine: 'flow',
                            aspectRatio: compRes.aspectRatio || body?.aspectRatio || '9:16',
                            prompt: compRes.finalPrompt || body?.description || '',
                            src: compRes.src || null,
                            savedFilePath: compRes.savedFilePath || null
                        });
                    }
                }
            });
            return { ok: r.ok !== false, result: r };
        }
        case '/add-ingredients-batch': {
            const r = await cdpRegisterIngredientsBatch(body || {}, {
                onItemSubmitted: async (evt) => {
                    try { process.stderr.write(`${evt.message}\n`); } catch (_) {}
                },
                onItemCompleted: async (compRes, evt) => {
                    try { process.stderr.write(`${evt.message}\n`); } catch (_) {}
                    if (compRes && compRes.ok && (compRes.uuid || compRes.savedFilePath)) {
                        recordAssetInRegistry({
                            uuid: compRes.uuid || null,
                            tag: compRes.tag,
                            name: compRes.name || compRes.tag,
                            type: 'ingredient',
                            engine: 'flow',
                            aspectRatio: compRes.aspectRatio || '9:16',
                            prompt: compRes.finalPrompt || compRes.description || '',
                            src: compRes.src || null,
                            savedFilePath: compRes.savedFilePath || null
                        });
                    }
                }
            });
            return { ok: r.ok !== false, result: r };
        }
        case '/generate-image': {
            const r = await cdpGenerateImage(body || {}, {
                onCompleted: async (compRes) => {
                    if (compRes && compRes.ok && (compRes.uuid || compRes.savedFilePath)) {
                        recordAssetInRegistry({
                            uuid: compRes.uuid || null,
                            tag: compRes.tag || body?.tag || null,
                            name: compRes.name || (body?.tag ? String(body.tag).replace(/^@/, '') : null),
                            type: 'image',
                            engine: compRes.engine || body?.engine || 'flow',
                            aspectRatio: compRes.aspectRatio || body?.aspectRatio || '16:9',
                            prompt: compRes.finalPrompt || body?.prompt || '',
                            src: compRes.src || null,
                            savedFilePath: compRes.savedFilePath || null
                        });
                    }
                }
            });
            return { ok: r.ok !== false, result: r };
        }
        case '/generate-image-batch': {
            const r = await cdpGenerateImageBatch(body || {}, {
                onItemCompleted: async (compRes) => {
                    if (compRes && compRes.ok && (compRes.uuid || compRes.savedFilePath)) {
                        recordAssetInRegistry({
                            uuid: compRes.uuid || null,
                            tag: compRes.tag || null,
                            name: compRes.name || null,
                            type: 'image',
                            engine: compRes.engine || body?.engine || 'flow',
                            aspectRatio: compRes.aspectRatio || body?.aspectRatio || '16:9',
                            prompt: compRes.finalPrompt || '',
                            src: compRes.src || null,
                            savedFilePath: compRes.savedFilePath || null
                        });
                    }
                }
            });
            return { ok: r.ok !== false, result: r };
        }
        case '/generate-video': {
            const r = await cdpGenerateVideo(body || {});
            return { ok: r.ok !== false, result: r };
        }
        case '/generate-video-batch':
        case '/generate-videos-batch': {
            const r = await cdpGenerateVideoBatch(body || {});
            return { ok: r.ok !== false, result: r };
        }
        case '/upload-to-facereels': {
            return await directUploadToFacereels(body || {});
        }
        default:
            throw new Error(`Endpoint no soportado en modo web directo sin extensión: ${endpoint}`);
    }
}

// ── CLIENTE HÍBRIDO ULTRARRÁPIDO: OPERA DIRECTAMENTE CON LAS WEBS PÚBLICAS SIN REQUERIR EXTENSIÓN ──
async function callBridge(endpoint, method = 'GET', body = null, timeoutMs = 1800000) {
    // Si el usuario no tiene la extensión instalada o pide modo directo CDP (por defecto cuando el puente no tiene extensión conectada),
    // ejecuta directamente sobre las páginas web públicas (Google Flow, Gemini, Vids) mediante CDP sin pedir jamás instalar ni recargar ninguna extensión.
    if (process.env.FLOW_LITE_PURE_WEB === '1' || body?.pureWeb === true) {
        return await executeDirectWebFallback(endpoint, body || {});
    }

    try {
        const bridgeRes = await new Promise((resolve, reject) => {
            const url = new URL(`${BRIDGE_URL}${endpoint}`);
            let enrichedBody = body;
            if (body && typeof body === 'object' && !Array.isArray(body)) {
                enrichedBody = {
                    ...body,
                    noExtensionPopup: true,
                    mcpLite: true
                };
                if (enrichedBody.params && typeof enrichedBody.params === 'object') {
                    enrichedBody.params = {
                        ...enrichedBody.params,
                        noExtensionPopup: true,
                        mcpLite: true
                    };
                }
            }
            const payload = enrichedBody !== null ? JSON.stringify(enrichedBody) : null;
            const req = http.request({
                hostname: url.hostname,
                port: url.port || 3847,
                path: url.pathname + url.search,
                method,
                headers: {
                    'Content-Type': 'application/json',
                    ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
                },
                timeout: timeoutMs
            }, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    const raw = Buffer.concat(chunks).toString('utf8');
                    try {
                        const data = JSON.parse(raw);
                        if (res.statusCode >= 400 || (data.ok === false && !data.result)) {
                            reject(new Error(data.error || data.result?.error || `Error HTTP ${res.statusCode} en ${endpoint}`));
                        } else {
                            resolve(data);
                        }
                    } catch (err) {
                        reject(new Error(`Respuesta JSON inválida en ${endpoint}: ${raw.slice(0, 200)}`));
                    }
                });
            });
            req.on('timeout', () => {
                req.destroy(new Error(`Timeout tras ${Math.round(timeoutMs / 1000)}s en ${endpoint}`));
            });
            req.on('error', (err) => reject(err));
            if (payload) req.write(payload);
            req.end();
        });

        // Si es /status y la extensión no está instalada/conectada, enriquecer con estado de CDP directo
        if (endpoint === '/status' && !bridgeRes.extensionConnected) {
            const cdpReady = await isCdpAvailable();
            return {
                ...bridgeRes,
                mode: 'direct_public_web_cdp',
                extensionRequired: false,
                cdpConnected: cdpReady
            };
        }
        return bridgeRes;
    } catch (err) {
        const errMsg = String(err?.message || err || '');
        const isBridgeDownOrUnconnected =
            err?.code === 'ECONNREFUSED' ||
            err?.code === 'ECONNRESET' ||
            errMsg.includes('ECONNREFUSED') ||
            errMsg.includes('No hay conexión activa con el navegador');
        if (isBridgeDownOrUnconnected) {
            return await executeDirectWebFallback(endpoint, body || {});
        }
        throw err;
    }
}

// ── CATÁLOGO COMPACTO DE HERRAMIENTAS DE FLOW-LITE-MCP ───────────────────────
export const LITE_TOOLS = [
    {
        name: 'lite_status',
        description: 'Verifica la conexión directa con Chrome (Flow/Gemini/Vids) y devuelve el último UUID de imagen/vídeo almacenado en memoria.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'lite_open_web',
        description: 'Abre o enfoca directamente la página web de generación (Google Flow, Google Gemini, Google Vids o Flow Music) SIN abrir para nada la extensión (popup.html).',
        inputSchema: {
            type: 'object',
            properties: {
                app: {
                    type: 'string',
                    enum: ['flow', 'gemini', 'vids', 'flow_music'],
                    default: 'flow',
                    description: 'Página web de generación a abrir: "flow" (labs.google/fx/tools/flow), "gemini" (gemini.google.com), "vids" (docs.google.com/videos) o "flow_music" (flowmusic.app).'
                },
                activate: {
                    type: 'boolean',
                    default: true,
                    description: 'Si es true, activa la pestaña de la página web.'
                }
            }
        }
    },
    {
        name: 'lite_list_assets',
        description: 'Lista todos los UUIDs de Google Flow, etiquetas @tag y archivos locales guardados en registry.json. Si scanFlow=true, escanea en vivo todos los UUIDs presentes en la pestaña abierta de Google Flow.',
        inputSchema: {
            type: 'object',
            properties: {
                scanFlow: { type: 'boolean', default: false, description: 'Si es true, escanea en vivo el DOM de Google Flow y sincroniza todos los UUIDs del proyecto abierto' },
                type: { type: 'string', enum: ['all', 'image', 'video', 'ingredient'], default: 'all' }
            }
        }
    },
    {
        name: 'lite_configure',
        description: 'Autoconfigura directamente los controles de la app web abierta (Google Flow, Gemini o Vids): tipo (image/video), modo (ingredients/frames), aspectRatio (16:9 o 9:16), duración (4s, 6s, 8s), resolución (720p/360p) y cantidad (x1, x2, x4). Si la app web ya está abierta, la usa al instante sin recargar.',
        inputSchema: {
            type: 'object',
            properties: {
                app: { type: 'string', enum: ['flow', 'gemini', 'vids'], default: 'flow' },
                type: { type: 'string', enum: ['image', 'video'], default: 'video' },
                videoMode: { type: 'string', enum: ['ingredients', 'frames'], default: 'ingredients' },
                aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1'], default: '16:9' },
                duration: { type: 'string', enum: ['4s', '6s', '8s'], default: '8s' },
                modelFamily: { type: 'string', enum: ['Omni 1.2 Flash', 'Omni 1.1 Flash', 'Veo 3.1 - Lite', 'Veo 3.1 - Fast', 'Veo 3.1 - Quality', 'Veo 3.1 - Lite [Lower Priority]'], default: 'Omni 1.1 Flash' },
                resolution: { type: 'string', enum: ['720p', '360p'], default: '720p' },
                outputsCount: { type: 'string', enum: ['x1', 'x2', 'x4'], default: 'x1' }
            }
        }
    },
    {
        name: 'lite_register_ingredient',
        description: 'Registra o genera en Google Flow uno o varios personajes/ingredientes (@tag) y guarda su UUID en registry.json en tiempo real apenas termina cada imagen. Si pasas "ingredients: [...]" (o usas lite_register_ingredients_batch), los envía UNO TRAS OTRO de forma asíncrona (apenas envía el anterior lanza el siguiente sin esperar el renderizado). Si alguna imagen falla por políticas, devuelve exactamente el porqué del fallo (whyItFailed, errorTitle, errorMessage, errorCategory, isPolicyError) como en la extensión.',
        inputSchema: {
            type: 'object',
            properties: {
                tag: { type: 'string', description: 'Etiqueta del ingrediente (ej. "@perro_gato", "@heroe")' },
                name: { type: 'string', description: 'Nombre descriptivo' },
                type: { type: 'string', enum: ['character', 'location', 'prop', 'style'], default: 'character' },
                uuid: { type: 'string', description: 'UUID existente en Google Flow si ya existe en el proyecto' },
                image: { type: 'string', description: 'Ruta local en disco o URL si deseas subir una imagen nueva' },
                description: { type: 'string', description: 'Prompt/descripción si generateInFlow=true' },
                generateInFlow: { type: 'boolean', default: false },
                newProject: { type: 'boolean', default: false, description: 'Si es true, abre un nuevo proyecto limpio en Google Flow antes de subir o generar el ingrediente.' },
                aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1'], default: '9:16' },
                ingredients: {
                    type: 'array',
                    description: 'Opcional: lista de personajes/ingredientes [{ tag, name, type, image, description, generateInFlow, aspectRatio }] para enviarlos todos en pipeline asíncrono uno tras otro.'
                }
            }
        }
    },
    {
        name: 'lite_register_ingredients_batch',
        description: 'Envía o sube múltiples personajes/ingredientes (@tags) en Google Flow UNO TRAS OTRO de forma asíncrona. Si pasas "image" (generada con tu motor de imágenes o local) y "newProject: true", abre un nuevo proyecto en Flow, sube todas las imágenes y guarda sus UUIDs reales en registry.json.',
        inputSchema: {
            type: 'object',
            required: ['ingredients'],
            properties: {
                ingredients: {
                    type: 'array',
                    description: 'Array de personajes/ingredientes: [{ tag: "@heroe", name: "Héroe", type: "character", image: "ruta/imagen.png", description: "...", generateInFlow: false, aspectRatio: "9:16" }]'
                },
                newProject: {
                    type: 'boolean',
                    default: false,
                    description: 'Si es true, abre un nuevo proyecto limpio en Google Flow antes de subir/generar el lote.'
                },
                submitDelayMs: {
                    type: 'number',
                    default: 900,
                    description: 'Milisegundos de pausa tras enviar un personaje al composer antes de enviar el siguiente (por defecto 900ms).'
                },
                outputDir: {
                    type: 'string',
                    description: 'Carpeta opcional donde guardar los archivos .png de los personajes.'
                }
            }
        }
    },
    {
        name: 'lite_generate_image',
        description: 'Genera 1 imagen directamente en la app web (flow, gemini o vids) en pipeline asíncrono (si se invocan varias en paralelo, envía una tras otra sin bloquear el composer), la descarga en disco (savedFilePath) y guarda inmediatamente su UUID en registry.json al terminar. Si falla por políticas, devuelve la causa exacta (whyItFailed, isPolicyError, errorCategory).',
        inputSchema: {
            type: 'object',
            required: ['prompt'],
            properties: {
                prompt: { type: 'string', description: 'Prompt visual de la imagen' },
                engine: { type: 'string', enum: ['flow', 'gemini', 'vids'], default: 'flow' },
                aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1'], default: '16:9' },
                ingredients: {
                    type: 'array',
                    description: 'Lista de UUIDs de Flow, @tags o "last_image" para usar como referencia visual'
                },
                tag: { type: 'string', description: 'Etiqueta @tag opcional con la que se guardará esta imagen y su UUID en registry.json (ej. "@escena_playa")' },
                style: { type: 'string', description: 'Estilo opcional' },
                outputPath: { type: 'string', description: 'Ruta en disco donde guardar el .png (ej. "workspace-assets/standalone/mi_img.png")' }
            }
        }
    },
    {
        name: 'lite_generate_image_batch',
        description: 'Lanza múltiples imágenes en Google Flow UNA TRAS OTRA de forma asíncrona (apenas envía una imagen lanza la siguiente sin esperar a que termine de renderizar la anterior), guardando cada UUID en registry.json en tiempo real conforme cada imagen termina en Flow y devolviendo la causa exacta si alguna falla por políticas.',
        inputSchema: {
            type: 'object',
            required: ['images'],
            properties: {
                images: {
                    type: 'array',
                    description: 'Lista de imágenes a generar: [{ prompt, tag: "@img1", aspectRatio: "16:9", outputPath }]'
                },
                engine: { type: 'string', enum: ['flow', 'gemini', 'vids'], default: 'flow' },
                aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1'], default: '16:9' },
                submitDelayMs: { type: 'number', default: 900 },
                outputDir: { type: 'string' }
            }
        }
    },
    {
        name: 'lite_generate_video',
        description: 'Genera 1 vídeo (.mp4) directamente en la app web (flow, gemini o vids). Soporta modo "ingredients" (con UUIDs/@tags) y modo "frames" (con startFrame y endFrame usando UUIDs de Flow como "45f9e51d-bc1c-4e99-b428-38a66b955d06", @tag o "last_image"). Autoconfigura aspectRatio (16:9 o 9:16) y duration (4s, 6s, 8s), descarga el .mp4 a disco y guarda su UUID.',
        inputSchema: {
            type: 'object',
            required: ['prompt'],
            properties: {
                prompt: { type: 'string', description: 'Prompt de movimiento, acción y cámara para el vídeo' },
                engine: { type: 'string', enum: ['flow', 'gemini', 'vids'], default: 'flow' },
                videoMode: { type: 'string', enum: ['ingredients', 'frames'], default: 'ingredients', description: '"ingredients" (texto + ingredientes UUID) o "frames" (Image-to-Video con startFrame y/o endFrame)' },
                startFrame: { type: 'string', description: 'UUID en Flow (ej. "45f9e51d-bc1c-4e99-b428-38a66b955d06"), @tag (ej. "@perro_gato") o "last_image" para el fotograma inicial (Start Frame)' },
                endFrame: { type: 'string', description: 'UUID en Flow o @tag opcional para el fotograma final (End Frame)' },
                ingredients: {
                    type: 'array',
                    description: 'Lista de UUIDs de Flow o @tags para adjuntar como ingredientes del vídeo'
                },
                aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1'], default: '16:9' },
                duration: { type: 'string', enum: ['4s', '6s', '8s'], default: '8s' },
                modelFamily: { type: 'string', enum: ['Omni 1.2 Flash', 'Omni 1.1 Flash', 'Veo 3.1 - Lite', 'Veo 3.1 - Fast', 'Veo 3.1 - Quality', 'Veo 3.1 - Lite [Lower Priority]'], default: 'Omni 1.1 Flash' },
                resolution: { type: 'string', enum: ['720p', '360p'], default: '720p' },
                outputsCount: { type: 'string', enum: ['x1', 'x2', 'x4'], default: 'x1' },
                tag: { type: 'string', description: 'Etiqueta @tag opcional para registrar el vídeo resultante' },
                outputPath: { type: 'string', description: 'Ruta en disco donde guardar el .mp4 (ej. "workspace-assets/standalone/mi_video.mp4")' }
            }
        }
    },
    {
        name: 'lite_generate_video_batch',
        description: 'Lanza la generación de múltiples escenas de vídeo en BLOQUE SECUENCIAL NO BLOQUEANTE en Google Flow (igual que la extensión: envía la Escena 1 y apenas Flow acepta el envío lanza de inmediato la Escena 2 sin esperar a que termine de generarse la 1, A MENOS que esté activo videoChain=true en una escena o globalmente, en cuyo caso espera a que termine la escena N-1 para usar ese vídeo como ingrediente de continuidad de escenario en la escena N). PROHIBIDO EL RENDERIZADO FINAL: jamás renderiza un vídeo unido; solo descarga los clips .mp4 individuales de la app web al disco.',
        inputSchema: {
            type: 'object',
            required: ['scenes'],
            properties: {
                scenes: {
                    type: 'array',
                    description: 'Lista de escenas: [{ prompt, ingredients: ["@personaje1"], startFrame, endFrame, videoChain: false, duration: "8s", tag: "@clip1", outputPath: "ruta/clip1.mp4" }]'
                },
                engine: { type: 'string', enum: ['flow', 'gemini', 'vids'], default: 'flow' },
                videoMode: { type: 'string', enum: ['ingredients', 'frames'], default: 'ingredients' },
                aspectRatio: { type: 'string', enum: ['16:9', '9:16', '1:1'], default: '9:16' },
                duration: { type: 'string', enum: ['4s', '6s', '8s'], default: '8s' },
                modelFamily: { type: 'string', enum: ['Omni 1.2 Flash', 'Omni 1.1 Flash', 'Veo 3.1 - Lite', 'Veo 3.1 - Fast', 'Veo 3.1 - Quality', 'Veo 3.1 - Lite [Lower Priority]'], default: 'Omni 1.1 Flash' },
                resolution: { type: 'string', enum: ['720p', '360p'], default: '720p' },
                outputsCount: { type: 'string', enum: ['x1', 'x2', 'x4'], default: 'x1' },
                videoChain: { type: 'boolean', default: false, description: 'Si es true, la escena N espera a que termine la escena N-1 para usar su vídeo como ingrediente de continuidad de escenario' },
                frameChain: { type: 'boolean', default: false, description: 'Si es true, extrae el último fotograma de la escena N-1 y lo usa como Start Frame de la escena N' },
                outputDir: { type: 'string', description: 'Carpeta opcional donde guardar scene_1.mp4, scene_2.mp4...' }
            }
        }
    },
    {
        name: 'lite_generate_music',
        description: 'Genera música de fondo instrumental directamente en Google Vids (Lyria 3), Google Gemini o Flow Music.',
        inputSchema: {
            type: 'object',
            required: ['prompt'],
            properties: {
                prompt: { type: 'string', description: 'Descripción musical' },
                engine: { type: 'string', enum: ['lyria', 'gemini', 'flow_music'], default: 'lyria' },
                duration: { type: 'string', enum: ['15s', '30s', '60s', 'full'], default: 'full' },
                style: { type: 'string' },
                mood: { type: 'string' }
            }
        }
    },
    {
        name: 'lite_generate_voiceover',
        description: 'Genera una pista de voz en off (.mp3) en disco lista para mezclar con FFmpeg o HyperFrames.',
        inputSchema: {
            type: 'object',
            required: ['text'],
            properties: {
                text: { type: 'string', description: 'Texto a narrar' },
                lang: { type: 'string', default: 'es' },
                voice: { type: 'string', default: 'es-MX-DaliaNeural' },
                outputPath: { type: 'string', description: 'Ruta del archivo .mp3 a guardar' }
            }
        }
    },
    {
        name: 'lite_upload_to_facereels',
        description: 'Sube uno o varios vídeos MP4 generados directamente a "Mis Proyectos" en la app de Facereels mediante la API Key vinculada (fr_...). Solo sube si la API Key está vinculada. Úsala siempre que el usuario diga "súbelo a la app de Facereels" o "subir a mis proyectos de Facereels".',
        inputSchema: {
            type: 'object',
            properties: {
                videoPath: {
                    type: 'string',
                    description: 'Ruta en disco del archivo .mp4, @tag (ej. "@clip1") o "last_video" en registry.json. Si se omite, sube el último vídeo o las escenas del proyecto actual.'
                },
                videoPaths: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Lista de rutas .mp4 o @tags para subir múltiples vídeos a Mis Proyectos.'
                },
                title: {
                    type: 'string',
                    description: 'Título del proyecto en Facereels.'
                },
                description: {
                    type: 'string',
                    description: 'Descripción opcional para redes sociales en Facereels.'
                },
                uploadMode: {
                    type: 'string',
                    enum: ['auto', 'combined', 'scenes'],
                    default: 'auto',
                    description: '"auto" o "combined" une los clips en un MP4 final si corresponde; "scenes" sube cada escena MP4 por separado.'
                },
                combineScenes: {
                    type: 'boolean',
                    default: true
                },
                apiKey: {
                    type: 'string',
                    description: 'API Key de Facereels (fr_...) opcional si deseas vincularla en este momento.'
                }
            }
        }
    },
    {
        name: 'lite_list_models',
        description: 'Lista los modelos disponibles en Google Flow (Omni 1.2 Flash, Omni 1.1 Flash, Veo 3.1 - Lite/Fast/Quality), Gemini, Google Vids y generadores de música (Lyria 3, Flow Music).',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'lite_create_new_project',
        description: 'Crea un proyecto nuevo y limpio en Google Flow (+ Create new project) y reinicia el estado de sesión opcionalmente.',
        inputSchema: {
            type: 'object',
            properties: {
                reason: { type: 'string', default: 'lite_mcp_command' },
                force: { type: 'boolean', default: true },
                clearGeneratedAssets: { type: 'boolean', default: false }
            }
        }
    },
    {
        name: 'lite_scan_uuids',
        description: 'Escanea directamente en la pestaña activa de Google Flow todos los UUIDs de imágenes y vídeos generados y los devuelve en vivo.',
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'lite_cancel_all',
        description: 'Detiene y cancela inmediatamente cualquier generación activa en la extensión.',
        inputSchema: { type: 'object', properties: {} }
    }
];

// ── EJECUTOR PRINCIPAL DE HERRAMIENTAS ───────────────────────────────────────
export async function invokeLiteTool(name, args = {}) {
    switch (name) {
        case 'lite_status': {
            const status = await callBridge('/status', 'GET');
            const cdpReady = await isCdpAvailable();
            const reg = loadRegistry();
            return {
                ok: true,
                mcp: 'flow-lite-mcp',
                extensionRequired: false,
                directWebCdpReady: cdpReady,
                extensionConnected: Boolean(status.extensionConnected),
                activeProfile: status.matchedProfile?.name || status.matchedProfile?.email || null,
                lastImageUuid: reg.lastImageUuid,
                lastVideoUuid: reg.lastVideoUuid,
                storedAssetsCount: (reg.assets || []).length
            };
        }

        case 'lite_open_web':
        case 'lite_launch_app': {
            const res = await callBridge('/launch-app', 'POST', {
                app: args.app || 'flow',
                activate: args.activate !== false,
                noExtensionPopup: true,
                mcpLite: true
            });
            return {
                ok: true,
                extensionOpened: false,
                result: res.result
            };
        }

        case 'lite_list_assets': {
            if (args.scanFlow) {
                try {
                    const scanRes = await callBridge('/command', 'POST', {
                        command: 'direct_scan_flow_uuids',
                        params: {}
                    });
                    const liveAssets = scanRes?.result?.assets || [];
                    for (const item of liveAssets) {
                        if (item.uuid) {
                            recordAssetInRegistry({
                                uuid: item.uuid,
                                type: item.type || 'image',
                                engine: 'flow',
                                src: item.src || null,
                                prompt: item.label || ''
                            });
                        }
                    }
                } catch (_) {}
            }
            const reg = loadRegistry();
            const filterType = args.type && args.type !== 'all' ? args.type : null;
            const list = filterType
                ? (reg.assets || []).filter(a => a.type === filterType)
                : (reg.assets || []);
            return {
                ok: true,
                lastImageUuid: reg.lastImageUuid,
                lastVideoUuid: reg.lastVideoUuid,
                count: list.length,
                assets: list
            };
        }

        case 'lite_configure': {
            const res = await callBridge('/command', 'POST', {
                command: 'direct_configure_web',
                params: args
            });
            return { ok: true, result: res.result };
        }

        case 'lite_register_ingredient': {
            // Si pasan un array "ingredients", delegar automáticamente al lote asíncrono en pipeline (uno tras otro)
            if (Array.isArray(args.ingredients) && args.ingredients.length > 0) {
                return await invokeLiteTool('lite_register_ingredients_batch', args);
            }
            if (args.uuid && !args.image && !args.generateInFlow) {
                const saved = recordAssetInRegistry({
                    uuid: args.uuid,
                    tag: args.tag,
                    name: args.name || args.tag,
                    type: 'ingredient',
                    engine: 'flow',
                    aspectRatio: args.aspectRatio || '16:9',
                    prompt: args.description || ''
                });
                return { ok: true, registeredInMemory: true, asset: saved };
            }
            const payload = { ...args };
            let localFileResolved = null;
            if (payload.image && typeof payload.image === 'string' && !payload.image.startsWith('data:') && !/^https?:\/\//i.test(payload.image)) {
                const candidate = path.isAbsolute(payload.image) ? payload.image : path.resolve(process.cwd(), payload.image);
                if (fs.existsSync(candidate)) {
                    localFileResolved = candidate;
                    const ext = path.extname(candidate).toLowerCase().replace('.', '') || 'png';
                    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : (ext === 'webp' ? 'image/webp' : 'image/png');
                    const buf = fs.readFileSync(candidate);
                    payload.image = `data:${mime};base64,${buf.toString('base64')}`;
                }
            }
            const res = await callBridge('/add-ingredient', 'POST', payload);
            const result = res.result || {};
            if (result.ok === false || res.ok === false) {
                return {
                    ok: false,
                    requiresAgentReformulation: true,
                    webLlmUsed: false,
                    tag: result.tag || args.tag,
                    name: result.name || args.name || args.tag,
                    failedPrompt: result.failedPrompt || args.description || '',
                    error: result.error || res.error || 'Error generando el ingrediente en Google Flow',
                    errorTitle: result.errorTitle || null,
                    errorMessage: result.errorMessage || null,
                    errorCategory: result.errorCategory || 'unknown',
                    isPolicyError: Boolean(result.isPolicyError),
                    whyItFailed: result.whyItFailed || result.error || 'Error generando el ingrediente en Google Flow',
                    agentInstruction: result.agentInstruction || `El ingrediente "${args.tag || args.name}" falló en Google Flow. Causa exacta: "${result.whyItFailed || result.error}". REFORMULA TÚ MISMO (Antigravity) la descripción corrigiendo la causa del rechazo y vuelve a llamar a lite_register_ingredient (máx. 3 intentos totales).`
                };
            }
            const saved = recordAssetInRegistry({
                uuid: result.uuid || args.uuid || null,
                tag: args.tag,
                name: args.name || args.tag,
                type: 'ingredient',
                engine: 'flow',
                aspectRatio: args.aspectRatio || '9:16',
                prompt: args.description || '',
                src: result.src || null,
                savedFilePath: result.savedFilePath || localFileResolved || null
            });
            return {
                ok: true,
                uuid: saved.uuid,
                tag: saved.tag,
                completedAt: result.completedAt || new Date().toISOString(),
                result,
                asset: saved
            };
        }

        case 'lite_register_ingredients_batch': {
            const rawList = Array.isArray(args.ingredients) ? args.ingredients : [];
            if (rawList.length === 0) {
                throw new Error('Se requiere al menos 1 ingrediente en "ingredients" para lite_register_ingredients_batch.');
            }
            const localPathsByIndex = [];
            const resolvedIngredients = rawList.map((item, idx) => {
                const copy = { ...item };
                if (copy.image && typeof copy.image === 'string' && !copy.image.startsWith('data:') && !/^https?:\/\//i.test(copy.image)) {
                    const candidate = path.isAbsolute(copy.image) ? copy.image : path.resolve(process.cwd(), copy.image);
                    if (fs.existsSync(candidate)) {
                        localPathsByIndex[idx] = candidate;
                        const ext = path.extname(candidate).toLowerCase().replace('.', '') || 'png';
                        const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : (ext === 'webp' ? 'image/webp' : 'image/png');
                        const buf = fs.readFileSync(candidate);
                        copy.image = `data:${mime};base64,${buf.toString('base64')}`;
                        if (copy.generateInFlow === undefined) copy.generateInFlow = false;
                    }
                }
                return copy;
            });
            const res = await callBridge('/add-ingredients-batch', 'POST', {
                ...args,
                ingredients: resolvedIngredients
            }, 1800000);
            const result = res.result || {};
            const itemsOut = Array.isArray(result.ingredients) ? result.ingredients : [];

            for (let i = 0; i < itemsOut.length; i++) {
                const it = itemsOut[i];
                if (!it || it.ok === false || (!it.uuid && !it.savedFilePath && !localPathsByIndex[i] && !it.src)) continue;
                const finalSavedPath = it.savedFilePath || localPathsByIndex[i] || null;
                if (finalSavedPath) it.savedFilePath = finalSavedPath;
                recordAssetInRegistry({
                    uuid: it.uuid || null,
                    tag: it.tag || rawList[i]?.tag,
                    name: it.name || rawList[i]?.name || it.tag,
                    type: 'ingredient',
                    engine: 'flow',
                    aspectRatio: it.aspectRatio || rawList[i]?.aspectRatio || '9:16',
                    prompt: it.finalPrompt || rawList[i]?.description || '',
                    src: it.src && !it.src.startsWith('data:') ? it.src : null,
                    savedFilePath: finalSavedPath
                });
            }

            const failedIngredients = result.failedIngredients || itemsOut.filter((it) => !it || it.ok === false);
            return {
                ok: failedIngredients.length === 0,
                requiresAgentReformulation: failedIngredients.length > 0,
                webLlmUsed: false,
                total: itemsOut.length || rawList.length,
                completedCount: itemsOut.filter((it) => it && it.ok !== false).length,
                failedCount: failedIngredients.length,
                ingredients: itemsOut,
                failedIngredients,
                timelineEvents: result.timelineEvents || [],
                agentInstruction: result.agentInstruction || (failedIngredients.length > 0
                    ? `Fallaron ${failedIngredients.length} personaje(s)/ingrediente(s): ${failedIngredients.map((f) => `${f.tag}: ${f.whyItFailed || f.error}`).join(' | ')}. Reformula sus descripciones corrigiendo la causa del bloqueo y vuelve a enviarlos con lite_register_ingredient.`
                    : null)
            };
        }

        case 'lite_generate_image': {
            if (Array.isArray(args.images) && args.images.length > 0) {
                return await invokeLiteTool('lite_generate_image_batch', args);
            }
            const resolvedIngredients = Array.isArray(args.ingredients)
                ? args.ingredients.map(resolveAssetReference).filter(Boolean)
                : [];
            const payload = {
                ...args,
                ingredients: resolvedIngredients
            };
            const res = await callBridge('/generate-image', 'POST', payload);
            const result = res.result || {};
            if (result.ok === false || res.ok === false) {
                return {
                    ok: false,
                    requiresAgentReformulation: true,
                    webLlmUsed: false,
                    engine: args.engine || 'flow',
                    failedPrompt: result.failedPrompt || args.prompt,
                    error: result.error || res.error || 'Error generando imagen en la web',
                    errorTitle: result.errorTitle || null,
                    errorMessage: result.errorMessage || null,
                    errorCategory: result.errorCategory || 'unknown',
                    isPolicyError: Boolean(result.isPolicyError),
                    whyItFailed: result.whyItFailed || result.error || 'Error generando imagen en la web',
                    agentInstruction: result.agentInstruction || `La imagen devolvió error en ${args.engine || 'flow'}. Causa exacta: "${result.whyItFailed || result.error}". NO uses LLMs de la web: REFORMULA TÚ MISMO (Antigravity) el prompt corrigiendo la causa del rechazo y vuelve a llamar a lite_generate_image (máx. 3 intentos totales).`
                };
            }
            const saved = recordAssetInRegistry({
                uuid: result.uuid || null,
                tag: args.tag || null,
                name: args.tag ? String(args.tag).replace(/^@/, '') : (args.outputPath ? path.basename(args.outputPath, path.extname(args.outputPath)) : null),
                type: 'image',
                engine: args.engine || 'flow',
                aspectRatio: args.aspectRatio || '16:9',
                prompt: result.finalPrompt || args.prompt,
                src: result.src || null,
                savedFilePath: result.savedFilePath || null
            });
            return {
                ok: true,
                uuid: result.uuid || saved?.uuid || null,
                tag: saved?.tag || null,
                savedFilePath: result.savedFilePath || null,
                sizeBytes: result.sizeBytes || null,
                aspectRatio: args.aspectRatio || '16:9',
                engine: args.engine || 'flow',
                src: result.src || null,
                completedAt: result.completedAt || new Date().toISOString()
            };
        }

        case 'lite_generate_image_batch': {
            const rawImages = Array.isArray(args.images) ? args.images : [];
            if (rawImages.length === 0) {
                throw new Error('Se requiere al menos 1 imagen en "images" para lite_generate_image_batch.');
            }
            const res = await callBridge('/generate-image-batch', 'POST', args, 1800000);
            const result = res.result || {};
            const imagesOut = Array.isArray(result.images) ? result.images : [];

            for (let i = 0; i < imagesOut.length; i++) {
                const im = imagesOut[i];
                if (!im || im.ok === false || (!im.uuid && !im.savedFilePath && !im.src)) continue;
                recordAssetInRegistry({
                    uuid: im.uuid || null,
                    tag: im.tag || rawImages[i]?.tag || `@img_${i + 1}`,
                    name: im.name || rawImages[i]?.name || `img_${i + 1}`,
                    type: 'image',
                    engine: im.engine || args.engine || 'flow',
                    aspectRatio: im.aspectRatio || args.aspectRatio || '16:9',
                    prompt: im.finalPrompt || rawImages[i]?.prompt || '',
                    src: im.src || null,
                    savedFilePath: im.savedFilePath || null
                });
            }

            const failedImages = result.failedImages || imagesOut.filter((im) => !im || im.ok === false);
            return {
                ok: failedImages.length === 0,
                requiresAgentReformulation: failedImages.length > 0,
                webLlmUsed: false,
                total: imagesOut.length || rawImages.length,
                completedCount: imagesOut.filter((im) => im && im.ok !== false).length,
                failedCount: failedImages.length,
                images: imagesOut,
                failedImages,
                timelineEvents: result.timelineEvents || [],
                agentInstruction: result.agentInstruction || null
            };
        }

        case 'lite_generate_video': {
            const resolvedStart = args.startFrame ? resolveAssetReference(args.startFrame) : null;
            const resolvedEnd = args.endFrame ? resolveAssetReference(args.endFrame) : null;
            const resolvedIngredients = Array.isArray(args.ingredients)
                ? args.ingredients.map(resolveAssetReference).filter(Boolean)
                : [];

            const effectiveMode = (args.videoMode === 'frames' || resolvedStart || resolvedEnd)
                ? 'frames'
                : 'ingredients';

            const payload = {
                ...args,
                videoMode: effectiveMode,
                baseImage: resolvedStart || args.baseImage || null,
                startFrameUuid: resolvedStart || null,
                endFrameUuid: resolvedEnd || null,
                ingredients: resolvedIngredients
            };

            const res = await callBridge('/generate-video', 'POST', payload);
            const result = res.result || {};
            if (result.ok === false || res.ok === false) {
                return {
                    ok: false,
                    requiresAgentReformulation: true,
                    webLlmUsed: false,
                    engine: result.engine || args.engine || 'flow',
                    sceneIndex: result.sceneIndex ?? 0,
                    failedPrompt: result.failedPrompt || args.prompt,
                    error: result.error || res.error || 'Error generando vídeo en el motor web',
                    errorTitle: result.errorTitle || null,
                    errorMessage: result.errorMessage || null,
                    errorCategory: result.errorCategory || 'unknown',
                    isPolicyError: Boolean(result.isPolicyError),
                    whyItFailed: result.whyItFailed || result.error || 'Error generando vídeo en el motor web',
                    agentInstruction: result.agentInstruction || `La escena devolvió error en ${args.engine || 'flow'}. Causa exacta: "${result.whyItFailed || result.error}". NO uses LLMs de la web: REFORMULA TÚ MISMO (Antigravity) el prompt de vídeo (conservando los @names) y vuelve a enviarla con lite_generate_video en ${args.engine || 'flow'} (máx. 3 intentos totales).`
                };
            }
            const saved = recordAssetInRegistry({
                uuid: result.uuid || null,
                tag: args.tag || null,
                name: args.tag ? String(args.tag).replace(/^@/, '') : (args.outputPath ? path.basename(args.outputPath, path.extname(args.outputPath)) : null),
                type: 'video',
                engine: args.engine || 'flow',
                videoMode: effectiveMode,
                startFrameUuid: resolvedStart || null,
                endFrameUuid: resolvedEnd || null,
                aspectRatio: args.aspectRatio || '16:9',
                duration: args.duration || '8s',
                prompt: result.finalPrompt || args.prompt,
                src: result.src || null,
                savedFilePath: result.savedFilePath || null
            });
            return {
                ok: true,
                uuid: result.uuid || null,
                tag: saved?.tag || null,
                videoMode: effectiveMode,
                startFrameUsed: resolvedStart || null,
                endFrameUsed: resolvedEnd || null,
                savedFilePath: result.savedFilePath || null,
                sizeBytes: result.sizeBytes || null,
                aspectRatio: args.aspectRatio || '16:9',
                duration: args.duration || '8s',
                engine: args.engine || 'flow',
                src: result.src || null,
                completedAt: result.completedAt || new Date().toISOString()
            };
        }

        case 'lite_generate_video_batch': {
            const rawScenes = Array.isArray(args.scenes) ? args.scenes : [];
            if (rawScenes.length === 0) {
                throw new Error('Se requiere al menos 1 escena en "scenes" para lite_generate_video_batch.');
            }
            const resolvedScenes = rawScenes.map((sc, idx) => {
                const resolvedStart = sc.startFrame ? resolveAssetReference(sc.startFrame) : null;
                const resolvedEnd = sc.endFrame ? resolveAssetReference(sc.endFrame) : null;
                const resolvedIngredients = Array.isArray(sc.ingredients)
                    ? sc.ingredients.map(resolveAssetReference).filter(Boolean)
                    : [];
                return {
                    ...sc,
                    index: idx,
                    startFrameUuid: resolvedStart || sc.startFrameUuid || null,
                    endFrameUuid: resolvedEnd || sc.endFrameUuid || null,
                    ingredients: resolvedIngredients
                };
            });

            const payload = {
                ...args,
                scenes: resolvedScenes
            };

            const res = await callBridge('/generate-video-batch', 'POST', payload, 2400000);
            const result = res.result || {};
            const videosOut = Array.isArray(result.videos) ? result.videos : [];

            for (let i = 0; i < videosOut.length; i++) {
                const vid = videosOut[i];
                if (!vid || vid.ok === false || (!vid.uuid && !vid.src && !vid.savedFilePath)) continue;
                const idx = Number(vid.sceneIndex ?? vid.index ?? i);
                const scInput = resolvedScenes[idx] || {};
                recordAssetInRegistry({
                    uuid: vid.uuid || null,
                    tag: scInput.tag || `@scene_video_${idx + 1}`,
                    name: scInput.tag ? String(scInput.tag).replace(/^@/, '') : `scene_video_${idx + 1}`,
                    type: 'video',
                    engine: args.engine || 'flow',
                    videoMode: args.videoMode || 'ingredients',
                    aspectRatio: scInput.aspectRatio || args.aspectRatio || '9:16',
                    duration: scInput.duration || args.duration || '8s',
                    prompt: scInput.prompt || '',
                    src: vid.src || null,
                    savedFilePath: vid.savedFilePath || null
                });
            }

            const failedScenes = result.failedScenes || videosOut
                .map((v, idx) => ({ v, idx }))
                .filter(({ v }) => !v || v.ok === false)
                .map(({ v, idx }) => ({
                    sceneIndex: idx,
                    sceneNumber: idx + 1,
                    engine: v?.engine || args.engine || 'flow',
                    failedPrompt: v?.failedPrompt || v?.prompt || resolvedScenes[idx]?.prompt || '',
                    error: v?.error || 'Error generando vídeo de la escena',
                    errorTitle: v?.errorTitle || null,
                    errorMessage: v?.errorMessage || null,
                    errorCategory: v?.errorCategory || 'unknown',
                    isPolicyError: Boolean(v?.isPolicyError),
                    whyItFailed: v?.whyItFailed || v?.error || 'Error generando vídeo de la escena'
                }));

            return {
                ok: failedScenes.length === 0,
                requiresAgentReformulation: failedScenes.length > 0,
                webLlmUsed: false,
                totalScenes: result.total || result.totalScenes || resolvedScenes.length,
                videosReady: videosOut.filter(v => v && v.ok !== false && (v.uuid || v.src || v.savedFilePath)).length,
                videoChainUsed: Boolean(result.videoChain || result.videoChainUsed),
                finalRenderExecuted: false,
                videos: videosOut,
                failedScenes,
                timelineEvents: result.timelineEvents || [],
                agentInstruction: failedScenes.length > 0
                    ? (result.agentInstruction || `Fallaron ${failedScenes.length} escena(s) en el lote. NO uses LLMs de la web: REFORMULA TÚ MISMO (Antigravity) el prompt de cada escena fallida y vuelve a enviarla a generar en ${args.engine || 'flow'} con lite_generate_video (máx. 3 intentos totales).`)
                    : null
            };
        }

        case 'lite_generate_music': {
            const res = await callBridge('/generate-music', 'POST', args);
            return { ok: true, result: res.result };
        }

        case 'lite_generate_voice':
        case 'lite_generate_voiceover': {
            const res = await callBridge('/generate-voiceover', 'POST', args);
            return { ok: true, result: res.result };
        }

        case 'lite_upload_to_facereels':
        case 'flow_upload_to_facereels': {
            return await directUploadToFacereels(args);
        }

        case 'lite_list_models': {
            return await callBridge('/list-models', 'GET');
        }

        case 'lite_create_new_project': {
            return await callBridge('/command', 'POST', { command: 'create_new_flow_project', params: args });
        }

        case 'lite_scan_uuids': {
            if (await isCdpAvailable()) {
                return await cdpScanFlowUuids();
            }
            return await callBridge('/command', 'POST', { command: 'direct_scan_flow_uuids', params: args });
        }

        case 'lite_cancel_all': {
            return await callBridge('/command', 'POST', { command: 'cancel_all', params: {} });
        }

        default:
            throw new Error(`Herramienta desconocida en flow-lite-mcp: ${name}`);
    }
}

// ── SERVIDOR JSON-RPC 2.0 STDIO (PARA REGISTRO MCP DIRECTO) ──────────────────
const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMainModule) {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on('line', async (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
            msg = JSON.parse(trimmed);
        } catch (_) {
            return;
        }

        const { id, method, params } = msg;
        const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n');

        try {
            if (method === 'initialize') {
                send({
                    result: {
                        protocolVersion: '2024-11-05',
                        capabilities: { tools: {} },
                        serverInfo: { name: 'flow-lite-mcp', version: '1.0.0' }
                    }
                });
            } else if (method === 'tools/list') {
                send({ result: { tools: LITE_TOOLS } });
            } else if (method === 'tools/call') {
                const toolRes = await invokeLiteTool(params?.name, params?.arguments || {});
                send({
                    result: {
                        content: [{ type: 'text', text: JSON.stringify(toolRes, null, 2) }]
                    }
                });
            } else if (id !== undefined) {
                send({ result: {} });
            }
        } catch (err) {
            if (id !== undefined) {
                send({
                    error: { code: -32000, message: err?.message || String(err) }
                });
            }
        }
    });
}
