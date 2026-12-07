'use strict';

const express = require('express');
const axios = require('axios');
const cors = require('cors');
const http = require('http');
const https = require('https');
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { wrapper } = require('axios-cookiejar-support');
const { CookieJar } = require('tough-cookie');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({
    noServer: true,
    perMessageDeflate: false
});

// CONFIG
const CONFIG_FILE = path.join(__dirname, 'config.json');

const DEFAULT_CONFIG = {
    port: 8787,
    adminUsername: 'admin',
    adminPassword: 'CHANGE_THIS_PASSWORD',
    masterApiKey: 'CHANGE_THIS_TO_A_LONG_RANDOM_SECRET'
};

if (!fs.existsSync(CONFIG_FILE)) {
    fs.writeFileSync(
        CONFIG_FILE,
        JSON.stringify(DEFAULT_CONFIG, null, 2),
        { mode: 0o600 }
    );
}

const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));

const PORT = Number(config.port || 8787);
const ADMIN_USER = String(config.adminUsername || '');
const ADMIN_PASS = String(config.adminPassword || '');
const MASTER_API_KEY = String(config.masterApiKey || '').trim();

if (!ADMIN_USER || !ADMIN_PASS || !MASTER_API_KEY ||
    MASTER_API_KEY.startsWith('CHANGE_THIS')) {
    throw new Error(
        'Set adminUsername, adminPassword and a strong masterApiKey in config.json'
    );
}

// DATABASE
const DB_FILE = path.join(__dirname, 'panels.json');

if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, '[]\n', { mode: 0o600 });
}

function getPanels() {
    try {
        const data = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        return Array.isArray(data) ? data : [];
    } catch (err) {
        console.error('[DB]', err.message);
        return [];
    }
}

let serverListCache = {
    data: null,
    expires: 0
};

function savePanels(panels) {
    const temp = DB_FILE + '.tmp';

    fs.writeFileSync(
        temp,
        JSON.stringify(panels, null, 2),
        { mode: 0o600 }
    );

    fs.renameSync(temp, DB_FILE);

    serverListCache = {
        data: null,
        expires: 0
    };
}

const adminSessions = new Map();
const panelClients = new Map();
const uploadTickets = new Map();

function getRequestProtocol(req) {
    const cfVisitor = req.headers['cf-visitor'];
    if (typeof cfVisitor === 'string' && cfVisitor.includes('"https"')) {
        return 'https';
    }

    const forwarded = req.headers['x-forwarded-proto'];
    if (typeof forwarded === 'string' && forwarded.length) {
        return forwarded.split(',')[0].trim().toLowerCase() === 'https'
            ? 'https'
            : 'http';
    }

    return req.socket.encrypted ? 'https' : 'http';
}

function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[ch]));
}

function normalizePanelUrl(value) {
    const parsed = new URL(String(value));

    if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new Error('Panel URL must use HTTP or HTTPS');
    }

    if (parsed.username || parsed.password) {
        throw new Error('Do not put credentials inside the panel URL');
    }

    return parsed.toString().replace(/\/+$/, '');
}

// AUTHENTICATION
async function getAuthenticatedClient(panel, forceRefresh = false) {
    if (!forceRefresh && panelClients.has(panel.id)) {
        return panelClients.get(panel.id);
    }

    if (panel.authType === 'apikey') {
        const client = axios.create({
            baseURL: panel.url,
            timeout: 30000,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
            headers: {
                Authorization: `Bearer ${panel.apiKey}`,
                Accept: 'application/json',
                'Content-Type': 'application/json'
            },
            validateStatus: () => true
        });

        const result = { client };
        panelClients.set(panel.id, result);

        return result;
    }

    if (panel.authType !== 'credentials') {
        throw new Error('Unsupported authentication type');
    }

    const jar = new CookieJar();

    const client = wrapper(axios.create({
        baseURL: panel.url,
        timeout: 30000,
        jar,
        withCredentials: true,
        headers: {
            'User-Agent': 'Mozilla/5.0 Chrome/122 Safari/537.36',
            Accept: 'application/json, text/plain, */*'
        },
        validateStatus: () => true
    }));

    const loginPage = await client.get('/auth/login');
    const html = String(loginPage.data || '');

    const tokenMatch =
        html.match(/name="_token"\s+value="([^"]+)"/) ||
        html.match(/content="([^"]+)"\s+name="csrf-token"/);

    const csrfToken = tokenMatch ? tokenMatch[1] : '';

    const login = await client.post('/auth/login', {
        user: panel.username,
        password: panel.password,
        _token: csrfToken
    }, {
        headers: {
            'X-CSRF-TOKEN': csrfToken,
            'X-Requested-With': 'XMLHttpRequest',
            'Content-Type': 'application/json'
        }
    });

    if (login.status >= 400) {
        throw new Error(`Panel login failed: HTTP ${login.status}`);
    }

    const cookies = await jar.getCookies(panel.url);
    const xsrf = cookies.find(c => c.key === 'XSRF-TOKEN');

    if (xsrf) {
        client.defaults.headers.common['X-XSRF-TOKEN'] =
            decodeURIComponent(xsrf.value);
    }

    client.defaults.headers.common['X-Requested-With'] =
        'XMLHttpRequest';

    const result = { client };
    panelClients.set(panel.id, result);

    return result;
}

// ADMIN AUTH
function requireAdmin(req, res, next) {
    const cookie = (req.headers.cookie || '')
        .split(';')
        .map(v => v.trim())
        .find(v => v.startsWith('admin_token='));

    const token = cookie
        ? decodeURIComponent(cookie.slice('admin_token='.length))
        : '';

    const expires = adminSessions.get(token);

    if (expires && expires > Date.now()) {
        return next();
    }

    adminSessions.delete(token);
    return res.redirect('/admin/login');
}

// MASTER API AUTHENTICATION HELPERS
function extractMasterToken(req) {
    const authorization = req.get('authorization') || '';
    const match = authorization.match(/^Bearer\s+(.+)$/i);

    if (match && match[1]) {
        return match[1].trim();
    }

    const customKey = req.get('x-master-api-key');
    if (customKey) return String(customKey).trim();

    return '';
}

function safeTokenCompare(received, expected) {
    if (!received || !expected) return false;

    const a = Buffer.from(received, 'utf8');
    const b = Buffer.from(expected, 'utf8');

    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

// CORS
app.use(cors({
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Accept',
        'X-Requested-With',
        'X-CSRF-TOKEN',
        'X-XSRF-TOKEN',
        'X-Master-API-Key'
    ]
}));

// UPLOAD TICKETS
function createUploadTicket(panelId, signedUrl) {
    const token = crypto.randomBytes(32).toString('hex');

    uploadTickets.set(token, {
        type: 'upload',
        panelId,
        signedUrl,
        expires: Date.now() + 10 * 60 * 1000
    });

    return token;
}

// HELPER: STREAM UPLOAD DIRECTLY TO WINGS
function streamToWings(req, res, panel, signedUrl, queryParams = {}) {
    let upstreamUrl;

    try {
        upstreamUrl = new URL(signedUrl);
        if (!['http:', 'https:'].includes(upstreamUrl.protocol)) {
            throw new Error('Invalid protocol');
        }
        // Preserve directory or extra query params sent by Pelican / Client
        for (const [key, val] of Object.entries(queryParams)) {
            if (val !== undefined && val !== null) {
                upstreamUrl.searchParams.set(key, String(val));
            }
        }
    } catch (err) {
        console.error('[UPLOAD URL PARSE]', err.message);
        return res.status(502).json({ error: 'Invalid signed upload URL' });
    }

    const transport = upstreamUrl.protocol === 'https:' ? https : http;
    const headers = {
        host: upstreamUrl.host,
        origin: new URL(panel.url).origin
    };

    if (req.headers['content-type']) {
        headers['content-type'] = req.headers['content-type'];
    }
    if (req.headers['content-length']) {
        headers['content-length'] = req.headers['content-length'];
    }
    if (req.headers['transfer-encoding']) {
        headers['transfer-encoding'] = req.headers['transfer-encoding'];
    }

    console.log(`[UPLOAD STREAM] -> ${upstreamUrl.origin}${upstreamUrl.pathname}${upstreamUrl.search}`);

    const upstreamReq = transport.request(upstreamUrl, {
        method: 'POST',
        headers,
        timeout: 0
    }, upstreamRes => {
        if (res.destroyed) {
            upstreamRes.destroy();
            return;
        }

        console.log(`[UPLOAD RESPONSE] Wings returned HTTP ${upstreamRes.statusCode}`);
        res.statusCode = upstreamRes.statusCode || 502;
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
        res.setHeader('Access-Control-Allow-Credentials', 'true');

        for (const name of [
            'content-type',
            'content-length',
            'cache-control',
            'etag'
        ]) {
            if (upstreamRes.headers[name]) {
                res.setHeader(name, upstreamRes.headers[name]);
            }
        }

        upstreamRes.on('error', err => {
            console.error('[UPLOAD RESPONSE ERR]', err.message);
            if (!res.destroyed) res.destroy(err);
        });

        upstreamRes.pipe(res);
    });

    upstreamReq.on('error', err => {
        console.error('[UPLOAD UPSTREAM ERR]', err.message);
        if (!res.headersSent && !res.destroyed) {
            res.status(502).json({
                error: 'Could not reach Wings',
                detail: err.message
            });
        } else if (!res.destroyed) {
            res.destroy(err);
        }
    });

    req.on('aborted', () => {
        upstreamReq.destroy(new Error('Client aborted upload'));
    });

    req.on('error', err => {
        console.error('[UPLOAD REQUEST ERR]', err.message);
        upstreamReq.destroy(err);
    });

    res.on('close', () => {
        if (!res.writableEnded) {
            upstreamReq.destroy(new Error('Client connection closed'));
        }
    });

    req.pipe(upstreamReq);
}

// 1. BROWSER TICKET UPLOAD PROXY (Before body parsers!)
app.post('/api/client/upload-proxy/:ticket', (req, res) => {
    const ticket = uploadTickets.get(req.params.ticket);

    if (
        !ticket ||
        ticket.type !== 'upload' ||
        ticket.expires < Date.now()
    ) {
        uploadTickets.delete(req.params.ticket);
        return res.status(410).json({
            error: 'Upload ticket expired. Request a new upload URL.'
        });
    }

    uploadTickets.delete(req.params.ticket);

    const panel = getPanels().find(p => p.id === ticket.panelId);
    if (!panel) {
        return res.status(404).json({ error: 'Panel not found' });
    }

    streamToWings(req, res, panel, ticket.signedUrl, req.query);
});

// 2. PELICAN / SERVER-SIDE MULTIPART UPLOAD ROUTE (Before body parsers!)
// Pelican sends POST /api/client/servers/{id}/files/upload directly with multipart/form-data
app.post('/api/client/servers/:server/files/upload', async (req, res) => {
    const receivedKey = extractMasterToken(req);
    if (!safeTokenCompare(receivedKey, MASTER_API_KEY)) {
        return res.status(401).json({
            errors: [{
                code: 'InvalidCredentialsException',
                status: '401',
                detail: 'Invalid Master API Key'
            }]
        });
    }

    const fullId = req.params.server;
    const separator = fullId.indexOf('_');

    if (separator < 1) {
        return res.status(404).json({
            errors: [{ status: '404', detail: 'Invalid server prefix' }]
        });
    }

    const panelId = fullId.slice(0, separator);
    const realId = fullId.slice(separator + 1);
    const panel = getPanels().find(p => p.id === panelId);

    if (!panel) {
        return res.status(404).json({
            errors: [{ status: '404', detail: 'Panel not found' }]
        });
    }

    console.log(`[PELICAN UPLOAD] Starting upload for ${fullId} (query: ${JSON.stringify(req.query)})`);

    // Pause incoming file stream while we fetch the signed Wings URL from Pterodactyl
    req.pause();

    try {
        let { client } = await getAuthenticatedClient(panel);
        const upstreamPath = `/api/client/servers/${encodeURIComponent(realId)}/files/upload`;

        let response = await client.get(upstreamPath, { params: req.query });

        if (
            [401, 419].includes(response.status) &&
            panel.authType === 'credentials'
        ) {
            ({ client } = await getAuthenticatedClient(panel, true));
            response = await client.get(upstreamPath, { params: req.query });
        }

        if (
            response.status !== 200 ||
            !response.data ||
            !response.data.attributes ||
            typeof response.data.attributes.url !== 'string'
        ) {
            console.error('[PELICAN UPLOAD] Failed to get Wings signed URL:', response.status, response.data);
            req.resume();
            return res.status(response.status || 502).json(response.data || {
                errors: [{ status: '502', detail: 'Failed to retrieve Wings upload URL' }]
            });
        }

        const signedUrl = response.data.attributes.url;
        req.resume();
        streamToWings(req, res, panel, signedUrl, req.query);
    } catch (err) {
        console.error('[PELICAN UPLOAD ERR]', err.message);
        req.resume();
        if (!res.headersSent) {
            res.status(502).json({
                errors: [{ status: '502', detail: 'Upload proxy error: ' + err.message }]
            });
        }
    }
});

// Body parsers AFTER upload routes so binary streams remain completely untouched
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use(express.text({ type: 'text/*', limit: '5mb' }));

// ADMIN PAGES
app.get('/', (req, res) => res.redirect('/admin'));

app.get('/admin/login', (req, res) => {
    res.send(`<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Admin Login</title>
<style>
body{background:#090d16;color:white;font-family:Arial;display:grid;place-items:center;height:100vh;margin:0}
form{background:#111827;padding:24px;border:1px solid #263244;border-radius:12px;width:min(320px,85vw)}
input,button{box-sizing:border-box;width:100%;padding:11px;margin:8px 0;background:#1f2937;color:white;border:1px solid #374151;border-radius:6px}
button{background:#4f46e5;border:0;font-weight:bold}
</style>
</head>
<body>
<form method="post" action="/admin/login">
<h2>Multi-Panel Manager</h2>
<input name="username" placeholder="Username" required>
<input name="password" type="password" placeholder="Password" required>
<button>Login</button>
</form>
</body>
</html>`);
});

app.post('/admin/login', (req, res) => {
    if (
        req.body.username === ADMIN_USER &&
        req.body.password === ADMIN_PASS
    ) {
        const token = crypto.randomBytes(32).toString('hex');
        adminSessions.set(token, Date.now() + 86400000);

        const secure =
            getRequestProtocol(req) === 'https' ? '; Secure' : '';

        res.setHeader(
            'Set-Cookie',
            `admin_token=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400${secure}`
        );

        return res.redirect('/admin');
    }

    res.status(401).send('Wrong username or password.');
});

app.get('/admin/logout', (req, res) => {
    const cookie = (req.headers.cookie || '')
        .split(';')
        .map(v => v.trim())
        .find(v => v.startsWith('admin_token='));

    if (cookie) {
        adminSessions.delete(
            decodeURIComponent(cookie.slice('admin_token='.length))
        );
    }

    res.setHeader(
        'Set-Cookie',
        'admin_token=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'
    );

    res.redirect('/admin/login');
});

app.get('/admin', requireAdmin, (req, res) => {
    const panels = getPanels();
    const baseUrl = `${getRequestProtocol(req)}://${req.headers.host}`;

    const rows = panels.map(p => `
        <div class="panel">
            <div>
                <b>${escapeHtml(p.name)}</b>
                <span class="badge">
                    ${p.authType === 'apikey' ? 'API Key' : 'Username / Password'}
                </span>
                <div class="url">${escapeHtml(p.url)}</div>
            </div>
            <form method="post" action="/admin/api/panels/delete/${encodeURIComponent(p.id)}">
                <button class="del">Delete</button>
            </form>
        </div>
    `).join('');

    res.send(`<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Multi Panel Manager</title>
<style>
body{background:#090d16;color:#e5e7eb;font-family:Arial;margin:0;padding:20px}
.wrap{max-width:950px;margin:auto}
.box{background:#111827;border:1px solid #263244;border-radius:10px;padding:16px;margin-bottom:18px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media(max-width:700px){.grid{grid-template-columns:1fr}}
input,select{box-sizing:border-box;width:100%;padding:10px;margin:7px 0 12px;background:#1f2937;color:white;border:1px solid #374151;border-radius:6px}
button{padding:10px 14px;background:#4f46e5;color:white;border:0;border-radius:6px;font-weight:bold}
.panel{background:#090d16;border:1px solid #263244;padding:12px;border-radius:8px;display:flex;justify-content:space-between;align-items:center;gap:10px;margin:9px 0}
.badge{font-size:11px;background:#312e81;color:#c7d2fe;padding:3px 6px;border-radius:4px}
.url{font-size:12px;color:#9ca3af;margin-top:5px;overflow-wrap:anywhere}
.del{background:#991b1b}
.hint{font-size:12px;color:#9ca3af}
</style>
</head>
<body>
<div class="wrap">
    <div style="display:flex;justify-content:space-between">
        <h2>Multi-Panel Manager</h2>
        <a href="/admin/logout" style="color:#f87171">Logout</a>
    </div>
    <div class="box grid">
        <div>
            <small>Resell API URL</small>
            <input readonly value="${escapeHtml(baseUrl)}" onclick="this.select()">
        </div>
        <div>
            <small>Master API Key</small>
            <input readonly value="${escapeHtml(MASTER_API_KEY)}" onclick="this.select()">
        </div>
    </div>
    <div class="grid">
        <section class="box">
            <h3>Add Pterodactyl Panel</h3>
            <form method="post" action="/admin/api/panels">
                <input name="name" placeholder="Panel name" required>
                <input name="url" type="url" placeholder="https://panel.example.com" required>
                <select name="authType" id="authType" onchange="toggleAuth()">
                    <option value="apikey">Client API Key</option>
                    <option value="credentials">Username / Password</option>
                </select>
                <div id="apiFields">
                    <input name="apiKey" placeholder="ptlc_ Client API Key">
                </div>
                <div id="loginFields" style="display:none">
                    <input name="username" placeholder="Username or Email">
                    <input name="password" type="password" placeholder="Password">
                </div>
                <button>Add Panel</button>
            </form>
            <p class="hint">Use Client API Key, not Application API Key. Credential login may not work with 2FA or custom login flows.</p>
        </section>
        <section class="box">
            <h3>Connected Panels (${panels.length})</h3>
            ${rows || '<p class="hint">No panels added yet.</p>'}
        </section>
    </div>
</div>
<script>
function toggleAuth(){
    const api = document.getElementById('authType').value === 'apikey';
    document.getElementById('apiFields').style.display = api ? 'block' : 'none';
    document.getElementById('loginFields').style.display = api ? 'none' : 'block';
}
</script>
</body>
</html>`);
});

// ADD PANEL
app.post('/admin/api/panels', requireAdmin, (req, res) => {
    try {
        const { name, url, authType, apiKey, username, password } = req.body;

        if (!name || !url || !['apikey', 'credentials'].includes(authType)) {
            return res.status(400).send('Missing panel details');
        }

        if (authType === 'apikey' && !(apiKey || '').trim()) {
            return res.status(400).send('Client API key required');
        }

        if (
            authType === 'credentials' &&
            (!(username || '').trim() || !password)
        ) {
            return res.status(400).send('Username and password required');
        }

        const panels = getPanels();

        panels.push({
            id: 'p' + crypto.randomBytes(5).toString('hex'),
            name: String(name).slice(0, 80),
            url: normalizePanelUrl(url),
            authType,
            apiKey: authType === 'apikey' ? String(apiKey).trim() : '',
            username: authType === 'credentials' ? String(username).trim() : '',
            password: authType === 'credentials' ? String(password) : ''
        });

        savePanels(panels);
        res.redirect('/admin');
    } catch (err) {
        res.status(400).send('Invalid panel settings: ' + escapeHtml(err.message));
    }
});

// DELETE PANEL
app.post('/admin/api/panels/delete/:id', requireAdmin, (req, res) => {
    const id = req.params.id;
    savePanels(getPanels().filter(p => p.id !== id));
    panelClients.delete(id);

    for (const [token, item] of uploadTickets) {
        if (item.panelId === id) uploadTickets.delete(token);
    }

    res.redirect('/admin');
});

// MASTER API AUTHENTICATION MIDDLEWARE
app.use('/api/client', (req, res, next) => {
    if (req.path.startsWith('/upload-proxy/')) {
        return next();
    }

    const receivedKey = extractMasterToken(req);

    if (!safeTokenCompare(receivedKey, MASTER_API_KEY)) {
        console.warn('[AUTH 401]', {
            path: req.originalUrl,
            method: req.method,
            authorizationHeaderPresent: Boolean(req.get('authorization')),
            customHeaderPresent: Boolean(req.get('x-master-api-key')),
            configuredKeyLoaded: Boolean(MASTER_API_KEY)
        });

        return res.status(401).json({
            errors: [{
                code: 'InvalidCredentialsException',
                status: '401',
                detail: 'Invalid Master API Key'
            }]
        });
    }

    next();
});

// ALL SERVERS
app.get('/api/client', async (req, res) => {
    if (
        serverListCache.data &&
        Date.now() < serverListCache.expires &&
        !req.query.page
    ) {
        return res.json(serverListCache.data);
    }

    const panels = getPanels();

    const lists = await Promise.all(
        panels.map(async panel => {
            try {
                let { client } = await getAuthenticatedClient(panel);
                let response = await client.get('/api/client', { params: req.query });

                if (
                    [401, 419].includes(response.status) &&
                    panel.authType === 'credentials'
                ) {
                    ({ client } = await getAuthenticatedClient(panel, true));
                    response = await client.get('/api/client', { params: req.query });
                }

                if (!response.data || !Array.isArray(response.data.data)) return [];

                return response.data.data.map(item => {
                    item.attributes.identifier =
                        `${panel.id}_${item.attributes.identifier}`;
                    return item;
                });
            } catch (err) {
                console.error(`[PANEL ${panel.name}]`, err.message);
                return [];
            }
        })
    );

    const all = lists.flat();
    const payload = {
        object: 'list',
        data: all,
        meta: {
            pagination: {
                total: all.length,
                count: all.length,
                per_page: all.length || 50,
                current_page: Number(req.query.page || 1),
                total_pages: 1,
                links: {}
            }
        }
    };

    if (!req.query.page) {
        serverListCache = { data: payload, expires: Date.now() + 10000 };
    }

    res.json(payload);
});

// GET FILE UPLOAD URL ROUTE (Pterodactyl & Pelican GET check)
app.get('/api/client/servers/:server/files/upload', async (req, res) => {
    const fullId = req.params.server;
    const separator = fullId.indexOf('_');

    if (separator < 1) {
        return res.status(404).json({
            errors: [{ status: '404', detail: 'Invalid server prefix' }]
        });
    }

    const panelId = fullId.slice(0, separator);
    const realId = fullId.slice(separator + 1);
    const panel = getPanels().find(p => p.id === panelId);

    if (!panel) {
        return res.status(404).json({
            errors: [{ status: '404', detail: 'Panel not found' }]
        });
    }

    const upstreamPath = `/api/client/servers/${encodeURIComponent(realId)}/files/upload`;

    try {
        let { client } = await getAuthenticatedClient(panel);
        let response = await client.get(upstreamPath, { params: req.query });

        if (
            [401, 419].includes(response.status) &&
            panel.authType === 'credentials'
        ) {
            ({ client } = await getAuthenticatedClient(panel, true));
            response = await client.get(upstreamPath, { params: req.query });
        }

        if (
            response.status === 200 &&
            response.data &&
            response.data.attributes &&
            typeof response.data.attributes.url === 'string'
        ) {
            const ticket = createUploadTicket(
                panelId,
                response.data.attributes.url
            );

            response.data.attributes.url =
                `${getRequestProtocol(req)}://${req.headers.host}/api/client/upload-proxy/${ticket}`;
        }

        return res.status(response.status).json(response.data);
    } catch (err) {
        console.error(`[UPLOAD URL ${panel.name}]`, err.message);
        return res.status(502).json({
            errors: [{ status: '502', detail: 'Failed to fetch upload URL' }]
        });
    }
});

// SERVER API PROXY
app.all(/^\/api\/client\/servers\/([^/]+)(.*)$/, async (req, res) => {
    const fullId = req.params[0];
    let subPath = req.params[1] || '';
    const separator = fullId.indexOf('_');

    if (separator < 1) {
        return res.status(404).json({
            errors: [{ status: '404', detail: 'Invalid server prefix' }]
        });
    }

    const panelId = fullId.slice(0, separator);
    const realId = fullId.slice(separator + 1);
    const panel = getPanels().find(p => p.id === panelId);

    if (!panel) {
        return res.status(404).json({
            errors: [{ status: '404', detail: 'Panel not found' }]
        });
    }

    if (subPath === '/startup/docker-image' && req.method === 'PUT') {
        subPath = '/settings/docker-image';
    }

    const upstreamPath =
        `/api/client/servers/${encodeURIComponent(realId)}${subPath}`;

    try {
        let { client } = await getAuthenticatedClient(panel);

        const makeRequest = () => client({
            method: req.method,
            url: upstreamPath,
            params: req.query,
            headers: {
                Accept: req.headers.accept || 'application/json',
                'Content-Type': req.headers['content-type'] || 'application/json'
            },
            data: ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
                ? req.body
                : undefined,
            transformResponse: [data => data]
        });

        let response = await makeRequest();

        if (
            [401, 419].includes(response.status) &&
            panel.authType === 'credentials'
        ) {
            ({ client } = await getAuthenticatedClient(panel, true));
            response = await makeRequest();
        }

        let body = response.data;
        const contentType = response.headers['content-type'] || '';

        if (contentType.includes('application/json') && body) {
            try {
                const parsed = JSON.parse(body);

                if (
                    subPath === '/websocket' &&
                    parsed.data &&
                    parsed.data.socket
                ) {
                    const protocol =
                        getRequestProtocol(req) === 'https' ? 'wss' : 'ws';
                    const ticket = crypto.randomBytes(18).toString('hex');

                    uploadTickets.set('ws_' + ticket, {
                        type: 'websocket',
                        panelId,
                        signedUrl: parsed.data.socket,
                        origin: panel.url,
                        expires: Date.now() + 5 * 60 * 1000
                    });

                    parsed.data.socket =
                        `${protocol}://${req.headers.host}/ws-tunnel/${ticket}`;
                }

                if (
                    req.method === 'GET' &&
                    subPath.replace(/\/+$/, '') === '/files/upload' &&
                    parsed.attributes &&
                    typeof parsed.attributes.url === 'string'
                ) {
                    const ticket = createUploadTicket(
                        panelId,
                        parsed.attributes.url
                    );

                    parsed.attributes.url =
                        `${getRequestProtocol(req)}://${req.headers.host}/api/client/upload-proxy/${ticket}`;
                }

                if (parsed.attributes && parsed.attributes.identifier) {
                    parsed.attributes.identifier = fullId;
                }

                body = JSON.stringify(parsed);
            } catch (err) {
                console.error('[API JSON]', err.message);
            }
        }

        if (contentType) res.setHeader('Content-Type', contentType);
        res.status(response.status).send(body);
    } catch (err) {
        console.error(`[API PROXY ${panel.name}]`, err.message);
        res.status(502).json({
            errors: [{ status: '502', detail: 'Bad Gateway' }]
        });
    }
});

// CONSOLE WEBSOCKET TUNNEL
server.on('upgrade', (request, socket, head) => {
    let parsedUrl;

    try {
        parsedUrl = new URL(request.url, `http://${request.headers.host}`);
    } catch (_) {
        return socket.destroy();
    }

    if (!parsedUrl.pathname.startsWith('/ws-tunnel/')) {
        return socket.destroy();
    }

    const ticketId = 'ws_' + parsedUrl.pathname.slice('/ws-tunnel/'.length);
    const ticket = uploadTickets.get(ticketId);
    uploadTickets.delete(ticketId);

    if (
        !ticket ||
        ticket.type !== 'websocket' ||
        ticket.expires < Date.now()
    ) {
        return socket.destroy();
    }

    let target;

    try {
        target = new URL(ticket.signedUrl);
        if (!['ws:', 'wss:'].includes(target.protocol)) return socket.destroy();
    } catch (_) {
        return socket.destroy();
    }

    wss.handleUpgrade(request, socket, head, clientWs => {
        const upstream = new WebSocket(target.toString(), {
            headers: { Origin: ticket.origin },
            perMessageDeflate: false,
            handshakeTimeout: 15000
        });

        const queue = [];
        let closed = false;

        function closeBoth(code, reason) {
            if (closed) return;
            closed = true;

            try {
                if (
                    clientWs.readyState === WebSocket.OPEN ||
                    clientWs.readyState === WebSocket.CONNECTING
                ) clientWs.close(code || 1011, reason);
            } catch (_) {}

            try {
                if (
                    upstream.readyState === WebSocket.OPEN ||
                    upstream.readyState === WebSocket.CONNECTING
                ) upstream.close(code || 1011, reason);
            } catch (_) {}
        }

        upstream.on('open', () => {
            while (queue.length && upstream.readyState === WebSocket.OPEN) {
                const item = queue.shift();
                upstream.send(item.data, { binary: item.binary }, err => {
                    if (err) closeBoth(1011, 'Upstream send failed');
                });
            }
        });

        clientWs.on('message', (data, isBinary) => {
            if (upstream.readyState === WebSocket.OPEN) {
                upstream.send(data, { binary: isBinary }, err => {
                    if (err) closeBoth(1011, 'Upstream send failed');
                });
            } else if (
                upstream.readyState === WebSocket.CONNECTING &&
                queue.length < 100
            ) {
                queue.push({ data, binary: isBinary });
            }
        });

        upstream.on('message', (data, isBinary) => {
            if (clientWs.readyState === WebSocket.OPEN) {
                clientWs.send(data, { binary: isBinary });
            }
        });

        clientWs.on('close', () => closeBoth(1000, 'Client closed'));

        upstream.on('close', (code, reason) => {
            if (clientWs.readyState === WebSocket.OPEN) {
                clientWs.close(code || 1000, reason);
            }
        });

        clientWs.on('error', err => {
            console.error('[WS CLIENT]', err.message);
            closeBoth(1011, 'Client socket error');
        });

        upstream.on('error', err => {
            console.error('[WS WINGS]', err.message);
            closeBoth(1011, 'Wings socket error');
        });
    });
});

// CLEANUP
setInterval(() => {
    const now = Date.now();

    for (const [key, item] of uploadTickets) {
        if (item.expires <= now) uploadTickets.delete(key);
    }

    for (const [key, expiry] of adminSessions) {
        if (expiry <= now) adminSessions.delete(key);
    }
}, 60000).unref();

// START
server.listen(PORT, '0.0.0.0', () => {
    console.log(`Multi-Panel Aggregator running on port ${PORT}`);
});
