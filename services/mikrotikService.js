const dns = require('dns');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { RouterOSClient } = require('routeros-client');
const { getSettingsWithCache } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const db = require('../config/database');

// Runtime patches for node-routeros to prevent uncaught exceptions under RouterOS v7
try {
  const { Channel } = require('node-routeros/dist/Channel');
  const { Receiver } = require('node-routeros/dist/connector/Receiver');
  const { RosException } = require('node-routeros/dist/RosException');

  // 1. Prevent onUnknown from throwing a synchronous exception which crashes the process.
  Channel.prototype.onUnknown = function(reply) {
    logger.warn(`[MikroTik Channel] Received unknown reply: ${reply}`);
  };

  // 2. Reject the write promise when receiving an unknown reply, so it can be handled by try-catch.
  const originalWrite = Channel.prototype.write;
  Channel.prototype.write = function(params, isStream = false, returnPromise = true) {
    if (returnPromise) {
      this.streaming = isStream;
      params.push('.tag=' + this.id);
      this.on('data', (packet) => this.data.push(packet));
      return new Promise((resolve, reject) => {
        this.once('done', (data) => resolve(data));
        this.once('trap', (data) => reject(new Error(data.message)));
        this.once('unknown', (reply) => {
          reject(new RosException('UNKNOWNREPLY', { reply: reply }));
        });
        this.readAndWrite(params);
      });
    }
    return originalWrite.call(this, params, isStream, returnPromise);
  };

  // 3. Prevent sendTagData from throwing a synchronous exception when tag is unregistered.
  Receiver.prototype.sendTagData = function(currentTag) {
    const tag = this.tags.get(currentTag);
    if (tag) {
      tag.callback(this.currentPacket);
    } else {
      logger.warn(`[MikroTik Receiver] Received data for unregistered tag: ${currentTag}`);
    }
    this.cleanUp();
  };
} catch (e) {
  logger.error(`[MikroTik Patch] Failed to apply runtime patches: ${e.message}`);
}

const connectionProbeCache = new Map();
const listCache = new Map();

// CACHE DISABLED untuk data yang selalu akurat
const CACHE_ENABLED = false; // Set false untuk disable cache

function cacheKey(routerId, name) {
  const rid = routerId == null || String(routerId).trim() === '' ? 'default' : String(routerId).trim();
  return `${name}:${rid}`;
}

function getCachedList(key, ttlMs) {
  if (!CACHE_ENABLED) return null; // Skip cache jika disabled
  const hit = listCache.get(key);
  if (!hit) return null;
  const age = Date.now() - Number(hit.ts || 0);
  if (age >= Math.max(0, Number(ttlMs) || 0)) return null;
  return hit.data;
}

function setCachedList(key, data) {
  if (!CACHE_ENABLED) return; // Skip cache jika disabled
  listCache.set(key, { ts: Date.now(), data });
}

function clearCachedByPrefix(prefix) {
  for (const k of listCache.keys()) {
    if (String(k).startsWith(prefix)) listCache.delete(k);
  }
}

function withTimeout(promise, timeoutMs, label) {
  const ms = Math.max(200, Number(timeoutMs) || 0);
  if (!ms) return promise;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const t = setTimeout(() => {
        clearTimeout(t);
        reject(new Error(`Timeout ${ms}ms${label ? `: ${label}` : ''}`));
      }, ms);
    })
  ]);
}

async function canConnectTcp(host, port, timeoutMs = 1200) {
  const h = String(host || '').trim();
  const p = Number(port) || 0;
  if (!h || !p) return false;
  return await new Promise((resolve) => {
    const socket = net.connect({ host: h, port: p });
    const done = (ok) => {
      try { socket.destroy(); } catch {}
      resolve(Boolean(ok));
    };
    socket.setTimeout(Math.max(200, Number(timeoutMs) || 1200));
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function resolveIpv4(hostname) {
  const host = String(hostname || '').trim();
  if (!host) return '';
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) return host;

  if (dns.promises && typeof dns.promises.lookup === 'function') {
    const res = await dns.promises.lookup(host, { family: 4 });
    return res && res.address ? String(res.address) : '';
  }

  return await new Promise((resolve, reject) => {
    dns.lookup(host, { family: 4 }, (err, address) => {
      if (err) return reject(err);
      resolve(String(address || ''));
    });
  });
}

function toKebabCase(key) {
  const s = String(key || '').trim();
  if (!s) return s;
  if (s.includes('-') || s.startsWith('.') || s.startsWith('=') || s.startsWith('?')) return s;
  return s.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
}

function toCamelCaseKey(key) {
  return String(key || '').replace(/-([a-z0-9])/g, (_, c) => String(c).toUpperCase());
}

function augmentRow(row) {
  if (!row || typeof row !== 'object') return row;
  for (const [k, v] of Object.entries(row)) {
    if (!k || k.startsWith('.') || k.includes('-') === false) continue;
    const camel = toCamelCaseKey(k);
    if (camel && row[camel] === undefined) row[camel] = v;
  }
  return row;
}

class MenuAdapter {
  constructor(api, basePath, filters = []) {
    this.api = api;
    this.basePath = basePath;
    this.filters = filters;
  }

  where(keyOrObj, value) {
    const next = [...this.filters];
    if (keyOrObj && typeof keyOrObj === 'object') {
      for (const [k, v] of Object.entries(keyOrObj)) next.push(this.#toQueryWord(k, v));
    } else {
      next.push(this.#toQueryWord(keyOrObj, value));
    }
    return new MenuAdapter(this.api, this.basePath, next);
  }

  async get() {
    const words = [`${this.basePath}/print`, ...this.filters];
    const res = await this.api.send(words);
    return Array.isArray(res) ? res.map(augmentRow) : [];
  }

  async getOnly() {
    const rows = await this.get();
    return rows && rows.length ? rows[0] : null;
  }

  async add(data) {
    const words = [`${this.basePath}/add`, ...this.#toSetWords(data)];
    const res = await this.api.send(words);
    return res;
  }

  async set(data, id) {
    const rid = String(id || '').trim();
    const words = [`${this.basePath}/set`, `=.id=${rid}`, ...this.#toSetWords(data)];
    const res = await this.api.send(words);
    return res;
  }

  async remove(id) {
    const rid = String(id || '').trim();
    const words = [`${this.basePath}/remove`, `=.id=${rid}`];
    const res = await this.api.send(words);
    return res;
  }

  async update(data) {
    const rows = await this.get();
    for (const r of rows) {
      const rid = String(r?.['.id'] || '').trim();
      if (!rid) continue;
      await this.set(data, rid);
    }
    return [];
  }

  async exec(command, params) {
    const cmd = String(command || '').trim();
    if (!cmd) throw new Error('Command is required');
    const path = this.basePath === '/' ? `/${cmd}` : `${this.basePath}/${cmd}`;
    const words = [path, ...this.#toSetWords(params)];
    return await this.api.send(words);
  }

  #toQueryWord(key, value) {
    const k = String(key || '').trim();
    const v = value === undefined || value === null ? '' : String(value);
    const kk = k === 'id' ? '.id' : toKebabCase(k);
    return `?${kk}=${v}`;
  }

  #toSetWords(data) {
    const out = [];
    if (!data || typeof data !== 'object') return out;
    for (const [kRaw, vRaw] of Object.entries(data)) {
      if (vRaw === undefined) continue;
      const k = String(kRaw || '').trim();
      if (!k) continue;
      const kk = k === 'id' ? '.id' : toKebabCase(k);
      const v = vRaw === null ? '' : String(vRaw);
      out.push(`=${kk}=${v}`);
    }
    return out;
  }
}

class ClientAdapter {
  constructor(api) {
    this.api = api;
  }

  menu(path) {
    const raw = String(path || '').trim();
    const normalized = raw
      ? ('/' + raw.replace(/^\/+/, '').replace(/\s+/g, '/').replace(/\/+$/g, ''))
      : '/';
    return new MenuAdapter(this.api, normalized);
  }
}

async function getConnection(routerId = null) {
  let host, port, user, password;

  if (routerId === 'settings_json' || routerId === 'settings') {
    const settings = getSettingsWithCache();
    host = settings.mikrotik_host;
    port = settings.mikrotik_port || 8728;
    user = settings.mikrotik_user;
    password = settings.mikrotik_password;
    logger.info('[MikroTik] Using router from settings.json (explicitly requested)');
  } else if (routerId) {
    const router = db.prepare('SELECT * FROM routers WHERE id = ?').get(routerId);
    if (!router) throw new Error(`Router with ID ${routerId} not found`);
    host = router.host;
    port = router.port || 8728;
    user = router.user;
    password = router.password;
  } else {
    // Tidak ada routerId, coba cari router default dari database
    const defaultRouter = db.prepare('SELECT * FROM routers WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
    
    if (defaultRouter) {
      // Ada router aktif di database, gunakan itu
      host = defaultRouter.host;
      port = defaultRouter.port || 8728;
      user = defaultRouter.user;
      password = defaultRouter.password;
      logger.info(`[MikroTik] Using default router from database: ${defaultRouter.name} (${defaultRouter.host})`);
    } else {
      // Fallback ke settings.json untuk backward compatibility
      const settings = getSettingsWithCache();
      host = settings.mikrotik_host;
      port = settings.mikrotik_port || 8728;
      user = settings.mikrotik_user;
      password = settings.mikrotik_password;
      logger.info('[MikroTik] Using router from settings.json (no routers in database)');
    }
  }

  if (!host || !user) {
    throw new Error('MikroTik settings not configured');
  }

  const configuredPort = Number(port) || 8728;
  const tlsSetting = getSettingsWithCache().mikrotik_tls === true;
  const fallbackPort = configuredPort === 8728 ? 8729 : 8728;
  const candidates = configuredPort === fallbackPort ? [configuredPort] : [configuredPort, fallbackPort];
  const cacheKey = `${host}:${configuredPort}`; // per host+port agar router lain di host sama tidak tertukar
  const now = Date.now();
  const cached = connectionProbeCache.get(cacheKey);
  if (cached && cached.failUntil && now < cached.failUntil) {
    const e = new Error(cached.failMessage || `Tidak bisa konek ke MikroTik ${host}:${configuredPort}.`);
    e.code = 'ECONNREFUSED';
    throw e;
  }
  let selectedPort = (cached && cached.okUntil && now < cached.okUntil && cached.port) ? Number(cached.port) : 0;
  if (!selectedPort) {
    for (const p of candidates) {
      const ok = await canConnectTcp(host, p, 1200);
      if (ok) {
        selectedPort = p;
        break;
      }
    }
    if (!selectedPort) {
      const failMessage = `Tidak bisa konek ke MikroTik ${host}:${configuredPort} (juga sudah coba ${fallbackPort}). Pastikan IP/port benar dan service API (8728) atau API-SSL (8729) aktif di MikroTik.`;
      connectionProbeCache.set(cacheKey, { port: 0, okUntil: 0, failUntil: now + 5000, failMessage });
      const e = new Error(failMessage);
      e.code = 'ECONNREFUSED';
      throw e;
    }
  }

  try {
    const useTls = selectedPort === 8729 || tlsSetting === true;
    const api = new RouterOSClient({
      host,
      port: selectedPort,
      user,
      password,
      tls: useTls ? { rejectUnauthorized: false } : false, // dukung self-signed cert (port 8729 api-ssl)
      timeout: 5000
    });

    // Attach defensive error listener to prevent unhandled 'error' events
    // from crashing the process when connection is refused or drops
    if (typeof api.on === 'function') {
      api.on('error', (err) => {
        logger.error(`[MikroTik] Connection error event (${host}): ${err?.message || err}`);
      });
    }

    if (api.rosApi && typeof api.rosApi.on === 'function') {
      api.rosApi.on('error', (err) => {
        logger.error(`[MikroTik Raw API] Connection or parser error (${host}): ${err?.message || err}`);
      });
    }

    await api.connect();
    connectionProbeCache.set(cacheKey, { port: selectedPort, okUntil: Date.now() + 30000, failUntil: 0, failMessage: '' });
    
    // Adapt api so that it exposes the expected .send method and correct close logic
    api.send = async (words) => {
      if (!api.rosApi || typeof api.rosApi.write !== 'function') {
        throw new Error('MikroTik API connection is not established');
      }
      return await api.rosApi.write(words);
    };

    const originalClose = typeof api.close === 'function' ? api.close.bind(api) : null;
    api.close = async () => {
      try {
        if (originalClose) return await originalClose();
      } catch {}
      return undefined;
    };
    if (typeof api.disconnect !== 'function') api.disconnect = api.close;
    
    const client = new ClientAdapter(api);
    return { client, api };
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (msg.includes('ECONNREFUSED') || msg.includes('ETIMEDOUT') || msg.includes('EHOSTUNREACH')) {
      connectionProbeCache.set(cacheKey, {
        port: 0,
        okUntil: 0,
        failUntil: Date.now() + 5000,
        failMessage: `Tidak bisa konek ke MikroTik ${host}:${selectedPort}. ${msg}`
      });
    }
    logger.error(`Failed to connect to MikroTik (${host}): ${err?.message || err}`);
    throw err;
  }
}

async function checkConnection(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const identity = await conn.client.menu('/system/identity').getOnly();
    return Boolean(identity && (identity.name || identity['name']));
  } catch (e) {
    const msg = String(e?.message || '');
    if (msg.includes('not found')) throw e;
    return false;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getSystemIdentity(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const identity = await conn.client.menu('/system/identity').getOnly();
    return identity ? (identity.name || identity['name'] || 'MikroTik') : 'MikroTik';
  } catch (e) {
    return null;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getPppoeProfiles(routerId = null) {
  const ck = cacheKey(routerId, 'pppoeProfiles');
  const cached = getCachedList(ck, 15000);
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const start = Date.now();
    const raw = await conn.api.send([
      '/ppp/profile/print',
      '=.proplist=.id,name,local-address,remote-address,rate-limit,comment'
    ]);
    const ms = Date.now() - start;
    if (ms > 1200) logger.warn(`[MikroTik] Slow /ppp/profile/print (${ms}ms)`);
    const results = Array.isArray(raw) ? raw.map(augmentRow) : [];
    const mapped = results.map(r => ({
      id: r['.id'] || r.id,
      name: r.name,
      localAddress: r.localAddress || r['local-address'] || '-',
      remoteAddress: r.remoteAddress || r['remote-address'] || '-',
      rateLimit: r.rateLimit || r['rate-limit'] || '-',
      comment: r.comment || ''
    }));
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    logger.error('Error getting PPPoE profiles:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getPppoeUsers(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    // Only get secrets for pppoe service
    const results = await conn.client.menu('/ppp/secret').where('service', 'pppoe').get();
    return results.map(r => ({
      id: r['.id'],
      name: r.name,
      profile: r.profile,
      disabled: r.disabled === 'true'
    }));
  } catch (e) {
    logger.error('Error getting PPPoE users:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

// Function to isolate a user
async function setPppoeProfile(username, profileName, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const secretMenu = conn.client.menu('/ppp/secret');
    const secrets = await secretMenu.where('name', username).get();
    
    if (!secrets || secrets.length === 0) {
      throw new Error(`PPPoE User ${username} not found in MikroTik`);
    }

    const secret = secrets[0];
    const secretId = secret['.id'] || secret.id;
    if (!secretId) {
      throw new Error(`PPPoE secret ID not found for user ${username}`);
    }
    const currentProfile = secret.profile;

    // Hanya update dan kick jika profil berubah
    if (currentProfile !== profileName) {
      logger.info(`[MikroTik] Changing profile for ${username}: ${currentProfile} -> ${profileName}`);
      await secretMenu.set({ profile: profileName }, secretId);
      
      // Putus sesi aktif agar klien reconnect dengan profil baru. Dibatasi waktu: kalau router tidak
      // merespons di sini, perubahan profil tetap dianggap berhasil dan proses (termasuk update database) lanjut.
      try {
        await Promise.race([
          kickPppoeUser(username, routerId),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout kick PPPoE')), 8000))
        ]);
      } catch (kickErr) {
        logger.warn(`[MikroTik] Kick PPPoE ${username} tidak selesai: ${kickErr.message}. Profil sudah diubah; sesi lama akan putus saat reconnect.`);
      }
    } else {
      logger.info(`[MikroTik] Profile for ${username} is already ${profileName}. Skipping update and kick.`);
    }

    return true;
  } catch (e) {
    logger.error(`Error setting PPPoE profile for ${username}:`, e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function kickPppoeUser(username, routerId = null) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) {
    logger.warn('[MikroTik] kickPppoeUser called without username. Skipping.');
    return false;
  }
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const sessions = await conn.client.menu('/ppp/active').where('name', normalizedUsername).get();
    
    if (sessions.length > 0) {
      logger.info(`[MikroTik] Kicking ${sessions.length} active session(s) for user: ${normalizedUsername}`);
      for (const s of sessions) {
        const sessionId = s['.id'] || s.id;
        if (!sessionId) {
          logger.warn(`[MikroTik] Skipping PPPoE active remove because session id missing for user: ${normalizedUsername}`);
          continue;
        }
        await conn.client.menu('/ppp/active').remove(sessionId);
      }
      activeSessionsMapCache = { ts: 0, data: new Map() };
      return true;
    }
    
    logger.info(`[MikroTik] No active PPPoE session found for user: ${normalizedUsername}`);
    return false;
  } catch (e) {
    logger.error(`Error kicking PPPoE user ${normalizedUsername}:`, e);
    return false;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function kickHotspotUser(username, routerId = null) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) return false;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const sessions = await conn.client.menu('/ip/hotspot/active').where('user', normalizedUsername).get();
    
    if (sessions.length > 0) {
      logger.info(`[MikroTik] Kicking ${sessions.length} active hotspot session(s) for user: ${normalizedUsername}`);
      for (const s of sessions) {
        const sessionId = s['.id'] || s.id;
        if (!sessionId) {
          logger.warn(`[MikroTik] Skipping Hotspot active remove because session id missing for user: ${normalizedUsername}`);
          continue;
        }
        await conn.client.menu('/ip/hotspot/active').remove(sessionId);
      }
      return true;
    }
    return false;
  } catch (e) {
    logger.warn(`Could not kick active hotspot connection for ${normalizedUsername}: ${e.message}`);
    return false;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

// Ambil SEMUA secret PPP (termasuk password & comment) untuk impor ke data pelanggan.
// Berbeda dengan getPppoeSecrets: tidak memakai cache dan MELEMPAR error bila router gagal dihubungi,
// supaya halaman impor bisa menampilkan penyebabnya (bukan daftar kosong yang menyesatkan).
// Catatan: password hanya terbaca jika user API di MikroTik memiliki policy "sensitive".
async function getPppoeSecretsFull(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = await withTimeout(
      conn.api.send([
        '/ppp/secret/print',
        '=.proplist=.id,name,password,profile,comment,remote-address,disabled,service'
      ]),
      90000,
      'getPppoeSecretsFull'
    );
    const isTrue = (v) => ['true', 'yes'].includes(String(v || '').toLowerCase());
    return (Array.isArray(rows) ? rows : [])
      .filter(r => {
        const svc = String(r?.service || '').toLowerCase();
        return svc === 'pppoe' || svc === 'any' || !svc;
      })
      .map(r => ({
        id: r['.id'] || '',
        name: String(r.name || '').trim(),
        password: String(r.password || ''),
        profile: String(r.profile || '').trim(),
        comment: String(r.comment || '').trim(),
        remoteAddress: String(r['remote-address'] || '').trim(),
        disabled: isTrue(r.disabled),
        service: String(r.service || '').toLowerCase()
      }))
      .filter(r => r.name);
  } finally {
    if (conn && conn.api) { try { conn.api.close(); } catch (_) {} }
  }
}

async function getPppoeSecrets(routerId = null) {
  const ck = cacheKey(routerId, 'pppoeSecrets');
  const cached = getCachedList(ck, 5000); // Reduced cache to 5s for real-time consistency
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    // Use proplist to only fetch needed fields for better performance
    let rows;
    try {
      rows = await withTimeout(
        conn.api.send([
          '/ppp/secret/print',
          '?service=pppoe', // Only get PPPoE service
          '=.proplist=.id,name,profile,local-address,remote-address,disabled,service'
        ]),
        25000, // Increased timeout to 25s for very slow routers
        'getPppoeSecrets'
      );
    } catch (timeoutErr) {
      // Fallback: try without proplist if timeout occurs
      logger.warn(`[MikroTik] Timeout with proplist, trying full query: ${timeoutErr.message}`);
      const allRows = await withTimeout(
        conn.client.menu('/ppp/secret').get(),
        30000, // 30 second timeout for fallback
        'getPppoeSecrets-fallback'
      );
      // Filter only pppoe service
      rows = Array.isArray(allRows) ? allRows.filter(r => {
        const svc = String(r?.service || '').toLowerCase();
        return svc === 'pppoe' || svc === 'any' || !svc;
      }) : [];
    }
    const mapped = Array.isArray(rows) ? rows.map(augmentRow) : [];
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    logger.error('Error getting PPPoE secrets:', e);
    // Return cached data if available, even if expired
    const staleCache = listCache.get(ck);
    if (staleCache && staleCache.data) {
      logger.warn('[MikroTik] Returning stale cache due to error');
      return staleCache.data;
    }
    return [];
  } finally {
    if (conn && conn.api) {
      try {
        conn.api.close();
      } catch (closeErr) {
        // Ignore close errors
      }
    }
  }
}

async function addPppoeSecret(data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/secret').add(data);
    listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
    listCache.delete(cacheKey(routerId, 'pppoeActive'));
    return res;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function updatePppoeSecret(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/secret').set(data, id);
    listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
    listCache.delete(cacheKey(routerId, 'pppoeActive'));
    return res;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function deletePppoeSecret(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/secret').remove(id);
    listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
    listCache.delete(cacheKey(routerId, 'pppoeActive'));
    return res;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function createPppoeSecret({ username, password, profile, remoteAddress, routerId = null }) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const secretData = {
      name: username,
      password: password,
      service: 'pppoe',
      profile: profile
    };
    
    // Add remote address if provided
    if (remoteAddress && remoteAddress.trim()) {
      secretData['remote-address'] = remoteAddress.trim();
    }
    
    const res = await conn.client.menu('/ppp/secret').add(secretData);
    listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
    listCache.delete(cacheKey(routerId, 'pppoeActive'));
    logger.info(`[MikroTik] Created PPPoE secret: ${username} with profile ${profile}`);
    return res;
  } catch (e) {
    logger.error(`Error creating PPPoE secret for ${username}:`, e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getPppoeActive(routerId = null) {
  const ck = cacheKey(routerId, 'pppoeActive');
  const cached = getCachedList(ck, 2000); // Very short cache (2s) for real-time active sessions
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    let rows = await withTimeout(
      conn.client.menu('/ppp/active').get(),
      10000,
      'getPppoeActive'
    ).catch(() => []);

    if (Array.isArray(rows) && rows.length > 0) {
      try {
        const ifaces = await withTimeout(
          conn.client.menu('/interface').get(),
          5000,
          'getPppoeActive-interface'
        ).catch(() => []);

        if (Array.isArray(ifaces) && ifaces.length > 0) {
          const ifaceMap = new Map();
          for (const f of ifaces) {
            const rawName = String(f.name || f['name'] || '').trim();
            const cleanName = rawName.replace(/^<|>$/g, '').trim().toLowerCase();
            const rx = Number(f['rx-byte'] || f['rx-bytes'] || f['rxByte'] || f['rxBytes'] || f['bytes-in'] || f['bytesIn'] || 0);
            const tx = Number(f['tx-byte'] || f['tx-bytes'] || f['txByte'] || f['txBytes'] || f['bytes-out'] || f['bytesOut'] || 0);
            const ifData = { rx, tx, rawName, cleanName };

            ifaceMap.set(cleanName, ifData);
            ifaceMap.set(rawName.toLowerCase(), ifData);

            if (cleanName.startsWith('pppoe-')) {
              const uname = cleanName.substring(6);
              if (uname) ifaceMap.set(uname, ifData);
            }
          }

          for (const s of rows) {
            const uname = String(s.name || s.user || '').trim().toLowerCase();
            const ifaceField = String(s.interface || s['interface'] || '').trim().toLowerCase().replace(/^<|>$/g, '');
            const match = ifaceMap.get(uname) || ifaceMap.get(`pppoe-${uname}`) || (ifaceField ? ifaceMap.get(ifaceField) : null);
            if (match) {
              s['bytes-in'] = match.rx;
              s['bytes-out'] = match.tx;
              s['bytesIn'] = match.rx;
              s['bytesOut'] = match.tx;
              s['rx-byte'] = match.rx;
              s['tx-byte'] = match.tx;
            }
          }
        }
      } catch (ifErr) {
        logger.warn(`[MikroTik] Error augmenting /interface bytes: ${ifErr.message}`);
      }
    }

    const mapped = Array.isArray(rows) ? rows.map(augmentRow) : [];
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    logger.error('Error getting active PPPoE sessions:', e);
    // Return cached data if available, even if expired
    const staleCache = listCache.get(ck);
    if (staleCache && staleCache.data) {
      logger.warn('[MikroTik] Returning stale active sessions cache due to error');
      return staleCache.data;
    }
    return [];
  } finally {
    if (conn && conn.api) {
      try {
        conn.api.close();
      } catch (closeErr) {
        // Ignore close errors
      }
    }
  }
}

function radiusOnlineEnabled() {
  try { return String(getSettingsWithCache().radius_enabled || '0') === '1'; } catch (e) { return false; }
}
function buildRadiusOnlineMap() {
  const map = new Map();
  try {
    const tz = (getSettingsWithCache().timezone) || 'Asia/Jakarta';
    const d = new Date(Date.now() - 20 * 60 * 1000);
    let cutoff;
    try {
      const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
      const o = {}; f.formatToParts(d).forEach(function (x) { o[x.type] = x.value; });
      cutoff = o.year + '-' + o.month + '-' + o.day + ' ' + o.hour + ':' + o.minute + ':' + o.second;
    } catch (e) { cutoff = d.toISOString().slice(0, 19).replace('T', ' '); }
    const rows = db.prepare("SELECT username, framed_ip, session_time, calling_station_id, input_octets, output_octets FROM radius_accounting WHERE status_type IN (1,3) AND updated_at >= ?").all(cutoff);
    for (const r of rows) {
      const u = String(r.username || '').trim().toLowerCase();
      if (!u) continue;
      map.set(u, {
        username: r.username, ip: r.framed_ip || '-',
        uptime: (r.session_time ? String(r.session_time) + 's' : '-'),
        callerId: r.calling_station_id || '',
        bytesIn: Number(r.input_octets || 0), bytesOut: Number(r.output_octets || 0),
        type: 'pppoe', source: 'radius', routerId: null, routerName: 'RADIUS'
      });
    }
  } catch (e) { try { logger.warn('[Online] buildRadiusOnlineMap: ' + e.message); } catch (_) {} }
  return map;
}

async function getActivePppoeSessionsMap() {
  if (radiusOnlineEnabled()) {
    const rm = buildRadiusOnlineMap();
    if (rm.size > 0) {
      const out = new Map();
      rm.forEach(function (v, k) { out.set(k, { ip: v.ip, uptime: v.uptime, callerId: v.callerId, routerId: null, routerName: 'RADIUS' }); });
      return out;
    }
  }
  const routers = getAllRouters().filter(r => r.is_active === 1 || r.is_active === '1' || r.is_active === true);
  const sessionsMap = new Map();
  for (const r of routers) {
    try {
      const actives = await getPppoeActive(r.id);
      for (const s of actives) {
        if (s.name) {
          sessionsMap.set(s.name.toLowerCase(), {
            ip: s.address,
            uptime: s.uptime,
            callerId: s['caller-id'] || '',
            routerId: r.id,
            routerName: r.name
          });
        }
      }
    } catch (err) {
      logger.error(`[MikroTik] Failed to get active PPPoE sessions from router ${r.name}: ${err.message}`);
    }
  }
  return sessionsMap;
}

let activeSessionsMapCache = { ts: 0, data: new Map() };

async function getAllActiveSessionsMap(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && activeSessionsMapCache.data && (now - activeSessionsMapCache.ts) < 3000 && activeSessionsMapCache.data.size > 0) {
    return activeSessionsMapCache.data;
  }

  // Sumber status online: accounting RADIUS bila aktif (fallback MikroTik bila kosong)
  if (radiusOnlineEnabled()) {
    const rm = buildRadiusOnlineMap();
    if (rm.size > 0) { activeSessionsMapCache = { ts: now, data: rm }; return rm; }
  }

  const routers = getAllRouters().filter(r => r.is_active === 1 || r.is_active === '1' || r.is_active === true);
  const sessionsMap = new Map();

  const withTimeout = (promise, ms = 4000) => {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), ms))
    ]).catch(() => []);
  };

  await Promise.all(routers.map(async (r) => {
    try {
      const pppoeActives = await withTimeout(getPppoeActive(r.id), 4000);
      if (Array.isArray(pppoeActives)) {
        for (const s of pppoeActives) {
          if (s && (s.name || s.user)) {
            const username = String(s.name || s.user).trim().toLowerCase();
            const bIn = Number(s['bytes-in'] || s['bytesIn'] || s['bytes_in'] || s['rx-byte'] || s['rx_byte'] || s['bytes-in-count'] || 0);
            const bOut = Number(s['bytes-out'] || s['bytesOut'] || s['bytes_out'] || s['tx-byte'] || s['tx_byte'] || s['bytes-out-count'] || 0);
            sessionsMap.set(username, {
              username: s.name || s.user,
              ip: s.address || s['address'] || '-',
              uptime: s.uptime || s['uptime'] || '-',
              callerId: s['caller-id'] || s['callerId'] || s['mac-address'] || '',
              bytesIn: bIn,
              bytesOut: bOut,
              type: 'pppoe',
              routerId: r.id,
              routerName: r.name
            });
          }
        }
      }
    } catch (err) {}

    try {
      const hsActives = await withTimeout(getHotspotActive(r.id), 4000);
      if (Array.isArray(hsActives)) {
        for (const s of hsActives) {
          if (s && (s.user || s.name)) {
            const username = String(s.user || s.name).trim().toLowerCase();
            const bIn = Number(s['bytes-in'] || s['bytesIn'] || s['bytes_in'] || s['rx-byte'] || s['rx_byte'] || s['bytes-in-count'] || 0);
            const bOut = Number(s['bytes-out'] || s['bytesOut'] || s['bytes_out'] || s['tx-byte'] || s['tx_byte'] || s['bytes-out-count'] || 0);
            sessionsMap.set(username, {
              username: s.user || s.name,
              ip: s.address || s['address'] || '-',
              uptime: s.uptime || s['uptime'] || '-',
              callerId: s['mac-address'] || s['macAddress'] || s['caller-id'] || '',
              bytesIn: bIn,
              bytesOut: bOut,
              type: 'hotspot',
              routerId: r.id,
              routerName: r.name
            });
          }
        }
      }
    } catch (err) {}
  }));

  if (sessionsMap.size > 0 || !activeSessionsMapCache.data || activeSessionsMapCache.data.size === 0) {
    activeSessionsMapCache = { ts: now, data: sessionsMap };
    return sessionsMap;
  }
  return activeSessionsMapCache.data;
}


async function getHotspotActive(routerId = null) {
  const ck = cacheKey(routerId, 'hotspotActive');
  const cached = getCachedList(ck, 5000); // Increased cache from 3s to 5s for better performance
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = await withTimeout(
      conn.client.menu('/ip/hotspot/active').get(),
      5000, // 5 second timeout
      'getHotspotActive'
    );
    setCachedList(ck, rows);
    return rows;
  } catch (e) {
    logger.debug('getHotspotActive: ' + e.message);
    if (/unknown reply|!empty/i.test(String(e.message))) return [];
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getIpPools(routerId = null) {
  const ck = cacheKey(routerId, 'ipPools');
  const cached = getCachedList(ck, 30000);
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = await conn.api.send(['/ip/pool/print', '=.proplist=.id,name,ranges,comment']);
    const mapped = (Array.isArray(rows) ? rows : [])
      .map(augmentRow)
      .map((r) => ({
        id: r['.id'] || r.id,
        name: r.name,
        ranges: r.ranges || r['ranges'] || '',
        comment: r.comment || ''
      }))
      .filter((p) => p && p.name);
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    logger.error('Error getting IP pools:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function addIpPool(data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/pool').add(data);
    listCache.delete(cacheKey(routerId, 'ipPools'));
    return res;
  } catch (e) { logger.error('Error adding IP pool:', e); throw e; }
  finally { if (conn && conn.api) conn.api.close(); }
}
async function updateIpPool(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/pool').set(data, id);
    listCache.delete(cacheKey(routerId, 'ipPools'));
    return res;
  } catch (e) { logger.error('Error updating IP pool:', e); throw e; }
  finally { if (conn && conn.api) conn.api.close(); }
}

async function deleteIpPool(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/pool').remove(id);
    listCache.delete(cacheKey(routerId, 'ipPools'));
    return res;
  } catch (e) { logger.error('Error deleting IP pool:', e); throw e; }
  finally { if (conn && conn.api) conn.api.close(); }
}

async function getQueueTypes(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = await conn.api.send(['/queue/type/print', '=.proplist=name']);
    return (Array.isArray(rows) ? rows : []).map(augmentRow).map((r) => r.name).filter(Boolean);
  } catch (e) { logger.error('Error getting queue types:', e); return []; }
  finally { if (conn && conn.api) conn.api.close(); }
}
async function getQueueParents(routerId = null) {
  let conn = null; const out = [];
  try {
    conn = await getConnection(routerId);
    try { const s1 = await conn.api.send(['/queue/simple/print', '=.proplist=name']); (Array.isArray(s1) ? s1 : []).map(augmentRow).forEach((r) => { if (r.name) out.push(r.name); }); } catch (e) {}
    try { const t1 = await conn.api.send(['/queue/tree/print', '=.proplist=name']); (Array.isArray(t1) ? t1 : []).map(augmentRow).forEach((r) => { if (r.name) out.push(r.name); }); } catch (e) {}
    try { const i1 = await conn.api.send(['/interface/print', '=.proplist=name']); (Array.isArray(i1) ? i1 : []).map(augmentRow).forEach((r) => { if (r.name) out.push(r.name); }); } catch (e) {}
    return Array.from(new Set(out));
  } catch (e) { logger.error('Error getting queue parents:', e); return []; }
  finally { if (conn && conn.api) conn.api.close(); }
}

// PPPoE Profiles CRUD
async function addPppoeProfile(data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/profile').add(data);
    listCache.delete(cacheKey(routerId, 'pppoeProfiles'));
    return res;
  } catch (e) {
    logger.error('Error adding PPPoE profile:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function updatePppoeProfile(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/profile').set(data, id);
    listCache.delete(cacheKey(routerId, 'pppoeProfiles'));
    return res;
  } catch (e) {
    logger.error('Error updating PPPoE profile:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function deletePppoeProfile(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/profile').remove(id);
    listCache.delete(cacheKey(routerId, 'pppoeProfiles'));
    return res;
  } catch (e) {
    logger.error('Error deleting PPPoE profile:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

// Hotspot Profiles CRUD (User Profiles)
async function getHotspotUserProfiles(routerId = null) {
  const ck = cacheKey(routerId, 'hotspotUserProfiles');
  const cached = getCachedList(ck, 15000);
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const start = Date.now();
    // Gunakan client.menu().get() karena dengan routeros-client sudah stabil dan tidak hang
    const rows = await conn.client.menu('/ip/hotspot/user/profile').get();
    const ms = Date.now() - start;
    if (ms > 1200) logger.warn(`[MikroTik] Slow /ip/hotspot/user/profile.get (${ms}ms)`);
    setCachedList(ck, rows);
    return rows;
  } catch (e) {
    logger.error('Error getting Hotspot user profiles:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getHotspotUserProfileById(id, routerId = null) {
  const rid = String(id || '').trim();
  if (!rid) throw new Error('Hotspot profile id is required');
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const raw = await conn.api.send([
      '/ip/hotspot/user/profile/print',
      `?.id=${rid}`,
      '=.proplist=.id,name,rate-limit,shared-users,session-timeout,on-login'
    ]);
    const rows = Array.isArray(raw) ? raw.map(augmentRow) : [];
    return rows.length ? rows[0] : null;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function addHotspotUserProfile(data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const name = String(data?.name || '').trim();
    if (!name) throw new Error('Nama profile hotspot wajib diisi');
    logger.info(`[MikroTik] add hotspot user profile start name="${name}" routerId=${routerId || ''}`);
    const menu = conn.client.menu('/ip/hotspot/user/profile');

    const payload = {
      name,
      'shared-users': data && data['shared-users'] != null ? data['shared-users'] : 1
    };

    if (data && data['rate-limit'] != null) {
      const rl = String(data['rate-limit'] || '').trim();
      const first = rl ? rl.split(/\\s+/)[0] : '';
      if (first) payload['rate-limit'] = first;
    }
    if (data && data['session-timeout'] != null) {
      const st = String(data['session-timeout'] || '').trim();
      const first = st ? st.split(/\\s+/)[0] : '';
      if (first) payload['session-timeout'] = first;
    }
    
    // Handle on-login (Mikhmon metadata)
    if (data && data['on-login'] != null) {
      const onLogin = String(data['on-login'] || '').trim();
      if (onLogin) payload['on-login'] = onLogin;
    }

    const op = menu.add(payload);
    const res = await withTimeout(op, 8000, '/ip/hotspot/user/profile/add').catch(async (err) => {
      const msg = String(err?.message || err || '');
      if (msg.includes('Timeout')) {
        try {
          const found = await withTimeout(menu.where('name', name).get(), 4000, '/ip/hotspot/user/profile/print(find-after-timeout)');
          if (Array.isArray(found) && found.length) return { timeoutRecovered: true };
        } catch {}
      }
      try { await conn.api.close(); } catch {}
      throw err;
    });

    logger.info(`[MikroTik] add hotspot user profile done name="${name}" routerId=${routerId || ''}`);
    listCache.delete(cacheKey(routerId, 'hotspotUserProfiles'));
    return res;
  } catch (e) {
    logger.error('Error adding Hotspot user profile:', e);
    throw e;
  } finally {
    if (conn && conn.api) {
      try { await conn.api.close(); } catch {}
    }
  }
}

async function updateHotspotUserProfile(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const safe = {};
    if (data && data.name != null && String(data.name).trim()) safe.name = String(data.name).trim();
    if (data && data['shared-users'] != null && String(data['shared-users']).trim()) safe['shared-users'] = String(data['shared-users']).trim();
    if (data && data['rate-limit'] != null) {
      const rl = String(data['rate-limit'] || '').trim();
      const first = rl ? rl.split(/\\s+/)[0] : '';
      if (first) safe['rate-limit'] = first;
    }
    if (data && data['session-timeout'] != null) {
      const st = String(data['session-timeout'] || '').trim();
      const first = st ? st.split(/\\s+/)[0] : '';
      if (first) safe['session-timeout'] = first;
    }
    
    // Handle on-login (Mikhmon metadata)
    if (data && data['on-login'] != null) {
      const onLogin = String(data['on-login'] || '').trim();
      if (onLogin) safe['on-login'] = onLogin;
    }

    const name = String(safe?.name || '').trim();
    logger.info(`[MikroTik] update hotspot user profile start id="${String(id || '')}" name="${name}" routerId=${routerId || ''}`);
    const op = conn.client.menu('/ip/hotspot/user/profile').set(safe, id);
    const res = await withTimeout(op, 8000, '/ip/hotspot/user/profile/set').catch(async (err) => {
      try { await conn.api.close(); } catch {}
      throw err;
    });
    logger.info(`[MikroTik] update hotspot user profile done id="${String(id || '')}" name="${name}" routerId=${routerId || ''}`);
    listCache.delete(cacheKey(routerId, 'hotspotUserProfiles'));
    return res;
  } catch (e) {
    logger.error('Error updating Hotspot user profile:', e);
    throw e;
  } finally {
    if (conn && conn.api) {
      try { await conn.api.close(); } catch {}
    }
  }
}

async function deleteHotspotUserProfile(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    logger.info(`[MikroTik] delete hotspot user profile start id="${String(id || '')}" routerId=${routerId || ''}`);
    const op = conn.client.menu('/ip/hotspot/user/profile').remove(id);
    const res = await withTimeout(op, 8000, '/ip/hotspot/user/profile/remove').catch(async (err) => {
      try { await conn.api.close(); } catch {}
      throw err;
    });
    logger.info(`[MikroTik] delete hotspot user profile done id="${String(id || '')}" routerId=${routerId || ''}`);
    listCache.delete(cacheKey(routerId, 'hotspotUserProfiles'));
    return res;
  } catch (e) {
    logger.error('Error deleting Hotspot user profile:', e);
    throw e;
  } finally {
    if (conn && conn.api) {
      try { await conn.api.close(); } catch {}
    }
  }
}

async function getHotspotUsers(routerId = null) {
  const ck = cacheKey(routerId, 'hotspotUsers');
  const cached = getCachedList(ck, 10000); // Reduced cache to 10s for more consistent data
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    // Use proplist to only fetch needed fields for better performance
    let rows;
    try {
      rows = await withTimeout(
        conn.api.send([
          '/ip/hotspot/user/print',
          '=.proplist=.id,name,profile,mac-address,disabled,comment'
        ]),
        20000, // Increased timeout to 20s for very slow routers
        'getHotspotUsers'
      );
    } catch (timeoutErr) {
      // Fallback: try without proplist if timeout occurs
      logger.warn(`[MikroTik] Timeout with proplist for hotspot users, trying full query: ${timeoutErr.message}`);
      rows = await withTimeout(
        conn.client.menu('/ip/hotspot/user').get(),
        25000, // 25 second timeout for fallback
        'getHotspotUsers-fallback'
      );
    }
    const mapped = Array.isArray(rows) ? rows.map(augmentRow) : [];
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    logger.error('Error getting Hotspot users:', e.message);
    // Return empty array instead of throwing to prevent page crash
    return [];
  } finally {
    if (conn && conn.api) {
      try {
        conn.api.close();
      } catch (closeErr) {
        // Ignore close errors
      }
    }
  }
}

async function addHotspotUser(data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/user').add(data);
    listCache.delete(cacheKey(routerId, 'hotspotUsers'));
    listCache.delete(cacheKey(routerId, 'hotspotActive'));
    return res;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function updateHotspotUser(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/user').set(data, id);
    listCache.delete(cacheKey(routerId, 'hotspotUsers'));
    listCache.delete(cacheKey(routerId, 'hotspotActive'));
    return res;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function deleteHotspotUser(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/user').remove(id);
    listCache.delete(cacheKey(routerId, 'hotspotUsers'));
    listCache.delete(cacheKey(routerId, 'hotspotActive'));
    return res;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getHotspotUserByName(username, routerId = null) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) throw new Error('Hotspot username wajib diisi');
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = await conn.client.menu('/ip/hotspot/user').where('name', normalizedUsername).get();
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const row = rows[0] || null;
    if (!row) return null;
    return { ...row, id: row.id || row['.id'] };
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function setHotspotUserDisabled(username, disabled, routerId = null) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) throw new Error('Hotspot username wajib diisi');
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const userMenu = conn.client.menu('/ip/hotspot/user');
    const rows = await userMenu.where('name', normalizedUsername).get();
    if (!Array.isArray(rows) || rows.length === 0) throw new Error(`Hotspot user "${normalizedUsername}" tidak ditemukan di MikroTik`);
    const row = rows[0] || null;
    const id = row ? (row['.id'] || row.id) : null;
    if (!id) throw new Error('ID hotspot user tidak ditemukan');
    await userMenu.set({ disabled: disabled ? 'true' : 'false' }, id);
    listCache.delete(cacheKey(routerId, 'hotspotUsers'));
    if (disabled) {
      try {
        const sessions = await conn.client.menu('/ip/hotspot/active').where('user', normalizedUsername).get();
        if (Array.isArray(sessions) && sessions.length) {
          for (const s of sessions) {
            const sid = s['.id'] || s.id;
            if (sid) await conn.client.menu('/ip/hotspot/active').remove(sid);
          }
        }
      } catch {}
      listCache.delete(cacheKey(routerId, 'hotspotActive'));
    }
    return true;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function upsertHotspotUser(data, routerId = null) {
  const username = String(data?.username || '').trim();
  if (!username) throw new Error('Hotspot username wajib diisi');
  const password = data?.password != null ? String(data.password) : '';
  const profile = data?.profile != null ? String(data.profile).trim() : '';
  const macAddress = data?.macAddress != null ? String(data.macAddress).trim() : '';
  const disabled = data?.disabled != null ? !!data.disabled : false;

  let conn = null;
  try {
    conn = await getConnection(routerId);
    const userMenu = conn.client.menu('/ip/hotspot/user');
    const existing = await userMenu.where('name', username).get();
    const row = Array.isArray(existing) && existing.length ? existing[0] : null;
    const id = row ? (row['.id'] || row.id) : null;

    const payload = {};
    if (!id) payload.name = username;
    if (password) payload.password = password;
    if (profile) payload.profile = profile;
    if (macAddress) payload['mac-address'] = macAddress;
    payload.disabled = disabled ? 'true' : 'false';

    if (id) {
      await userMenu.set(payload, id);
    } else {
      const addPayload = { ...payload, name: username };
      if (!addPayload.password) addPayload.password = username;
      await userMenu.add(addPayload);
    }

    listCache.delete(cacheKey(routerId, 'hotspotUsers'));
    if (disabled) {
      try {
        const sessions = await conn.client.menu('/ip/hotspot/active').where('user', username).get();
        if (Array.isArray(sessions) && sessions.length) {
          for (const s of sessions) {
            const sid = s['.id'] || s.id;
            if (sid) await conn.client.menu('/ip/hotspot/active').remove(sid);
          }
        }
      } catch {}
      listCache.delete(cacheKey(routerId, 'hotspotActive'));
    }

    return { ok: true, updated: !!id };
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getBackup(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const result = await conn.client.menu('/').exec('export');
    return result;
  } catch (e) {
    logger.error('Error exporting MikroTik config:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getSystemScripts(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    return await conn.client.menu('/system/script').get();
  } catch (e) {
    logger.error('Error getting MikroTik system scripts:', e);
    return [];
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getSystemResource(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const result = await conn.client.menu('/system/resource').get();
    return result[0];
  } catch (e) {
    logger.error('Error getting MikroTik system resource:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getHotspotProfiles(routerId = null) {
  const ck = cacheKey(routerId, 'hotspotProfiles');
  const cached = getCachedList(ck, 30000);
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = await conn.client.menu('/ip/hotspot/profile').get();
    setCachedList(ck, rows);
    return rows;
  } catch (e) {
    logger.error('Error getting Hotspot profiles:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function addHotspotProfile(data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/profile').add(data);
    listCache.delete(cacheKey(routerId, 'hotspotProfiles'));
    return res;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function updateHotspotProfile(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/profile').set(data, id);
    listCache.delete(cacheKey(routerId, 'hotspotProfiles'));
    return res;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function deleteHotspotProfile(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/profile').remove(id);
    listCache.delete(cacheKey(routerId, 'hotspotProfiles'));
    return res;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

// Router CRUD Services
function getAllRouters() {
  return db.prepare('SELECT * FROM routers ORDER BY name ASC').all();
}

function getRouterById(id) {
  return db.prepare('SELECT * FROM routers WHERE id = ?').get(id);
}

function createRouter(data) {
  return db.prepare(`
    INSERT INTO routers (name, host, port, user, password, description, is_active)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(data.name, data.host, data.port || 8728, data.user, data.password, data.description || '', data.is_active || 1);
}

function updateRouter(id, data) {
  return db.prepare(`
    UPDATE routers SET name=?, host=?, port=?, user=?, password=?, description=?, is_active=?
    WHERE id=?
  `).run(data.name, data.host, data.port || 8728, data.user, data.password, data.description || '', data.is_active || 1, id);
}

function deleteRouter(id) {
  return db.prepare('DELETE FROM routers WHERE id = ?').run(id);
}

/**
 * RouterOS (.rsc) untuk mengarahkan pelanggan di address-list LIST_ISOLIR ke portal billing
 * (HTTP ke IP server sesuai Pengaturan → URL Halaman Isolir). Salin ke Terminal / Import.
 * PPPoE: set profil isolir on-up agar IP masuk LIST_ISOLIR (sama seperti tombol Setup Firewall di panel).
 */
async function resolveIsolirPortalTarget(settings = {}) {
  const raw = String(settings.isolir_portal_url || settings.app_url || '').trim();
  if (!raw) {
    throw new Error('Isi URL Halaman Isolir di Pengaturan, contoh http://192.168.10.185:3001/isolated.');
  }

  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new Error('URL Halaman Isolir tidak valid.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) {
    throw new Error('URL Halaman Isolir harus menggunakan HTTP atau HTTPS.');
  }
  if (url.username || url.password) {
    throw new Error('URL Halaman Isolir tidak boleh memuat username atau password.');
  }

  const hostname = url.hostname;
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new Error('URL Halaman Isolir harus memakai IP/domain yang dapat dijangkau MikroTik, bukan localhost.');
  }

  let billingIp = hostname;
  if (net.isIP(hostname) !== 4) {
    try {
      billingIp = await resolveIpv4(hostname);
    } catch {
      throw new Error('Host URL Halaman Isolir tidak dapat di-resolve ke IPv4 dari server billing.');
    }
  }
  if (net.isIP(billingIp) !== 4 || billingIp.startsWith('127.') || billingIp === '0.0.0.0') {
    throw new Error('IP server dari URL Halaman Isolir tidak valid atau tidak dapat dijangkau MikroTik.');
  }

  const rawPort = String(settings.isolir_redirect_port == null ? '' : settings.isolir_redirect_port).trim();
  const redirectPort = rawPort ? Number(rawPort) : 8099;
  if (!Number.isInteger(redirectPort) || redirectPort < 1 || redirectPort > 65535) {
    throw new Error('Port Redirector Isolir harus berupa angka 1 sampai 65535.');
  }

  return { url: url.toString(), hostname, billingIp, redirectPort };
}

async function generateIsolirPortalScript() {
  const settings = getSettingsWithCache() || {};
  const target = await resolveIsolirPortalTarget(settings);
  const { url, hostname, billingIp, redirectPort } = target;
  const poolRange = getIsolirPoolAddressRange(settings);

  const lines = [
    '# ============================================================',
    '# Script halaman isolir / portal penagihan (generate Billing)',
    `# Sumber URL: ${url}`,
    `# Host: ${hostname}  →  IP NAT: ${billingIp}`,
    '# Address-list: LIST_ISOLIR — terisi dari rentang pool isolir di Pengaturan RADIUS billing + on-up profil PPPoE isolir.',
    '# Redirect HTTP saja. HTTPS tidak dialihkan karena redirector tidak dapat menangani TLS.',
    '# ============================================================',
    '',
    '# --- Daftar alamat server billing (entry milik script ini) ---',
    '/ip firewall address-list remove [find list=BILLING comment="OPEN_ISP_BILLING_PORTAL"]',
    `/ip firewall address-list add list=BILLING address=${billingIp} comment="OPEN_ISP_BILLING_PORTAL"`,
    '',
    '# --- Pool isolir (otomatis mengikuti Pengaturan RADIUS billing) ---',
    '/ip firewall address-list remove [find list=LIST_ISOLIR comment=\"BILLING_ISOLIR_POOL\"]',
    ...(poolRange ? [`/ip firewall address-list add list=LIST_ISOLIR address=${poolRange} comment=\"BILLING_ISOLIR_POOL\"`] : ['# (mode isolir = reject, tidak ada pool isolir)']),
    '',
    '# --- Bersihkan rule lama bertanda script ini agar tidak dobel jika dijalankan ulang ---',
    '/ip firewall filter remove [find comment=\"BILLING_ISOLIR_DNS\"]',
    '/ip firewall filter remove [find comment=\"BILLING_ISOLIR_DNS_TCP\"]',
    '/ip firewall filter remove [find comment=\"BILLING_ISOLIR_ALLOW\"]',
    '/ip firewall filter remove [find comment=\"BILLING_ISOLIR_WHATSAPP\"]',
    '/ip firewall filter remove [find comment=\"BILLING_ISOLIR_BLOCK_REST\"]',
    '/ip firewall nat remove [find comment=\"BILLING_ISOLIR_HTTP\"]',
    '/ip firewall address-list remove [find list=WHATSAPP comment=\"Meta/WhatsApp\"]',
    '',
    '# --- DNS ---',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR protocol=udp dst-port=53 action=accept comment="BILLING_ISOLIR_DNS"',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR protocol=tcp dst-port=53 action=accept comment="BILLING_ISOLIR_DNS_TCP"',
    '',
    '# --- Izinkan akses ke server portal billing ---',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR dst-address-list=BILLING action=accept comment="BILLING_ISOLIR_ALLOW"',
    '',
    '# --- Walled garden WhatsApp (agar pelanggan isolir tetap bisa terima OTP WhatsApp) ---',
    '/ip firewall address-list add list=WHATSAPP address=57.144.0.0/14 comment="Meta/WhatsApp" disabled=no',
    '/ip firewall address-list add list=WHATSAPP address=157.240.0.0/16 comment="Meta/WhatsApp" disabled=no',
    '/ip firewall address-list add list=WHATSAPP address=31.13.24.0/21 comment="Meta/WhatsApp" disabled=no',
    '/ip firewall address-list add list=WHATSAPP address=31.13.64.0/18 comment="Meta/WhatsApp" disabled=no',
    '/ip firewall address-list add list=WHATSAPP address=129.134.0.0/16 comment="Meta/WhatsApp" disabled=no',
    '/ip firewall address-list add list=WHATSAPP address=173.252.64.0/18 comment="Meta/WhatsApp" disabled=no',
    '/ip firewall address-list add list=WHATSAPP address=179.60.192.0/22 comment="Meta/WhatsApp" disabled=no',
    '/ip firewall address-list add list=WHATSAPP address=185.60.216.0/22 comment="Meta/WhatsApp" disabled=no',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR dst-address-list=WHATSAPP action=accept comment="BILLING_ISOLIR_WHATSAPP"',
    '',
    '# --- (Gateway legacy Tripay/Midtrans/Xendit/Duitku dihapus; pembayaran kini Mayar / QRIS statis) ---',
    '',
    '# --- NAT: HTTP pelanggan isolir dialihkan ke redirector (302 -> /isolated) ---',
    '#     dst-address-list=!BILLING agar trafik ke server portal tidak ikut di-NAT (cegah loop).',
    `/ip firewall nat add chain=dstnat protocol=tcp dst-port=80 src-address-list=LIST_ISOLIR dst-address-list=!BILLING action=dst-nat to-addresses=${billingIp} to-ports=${redirectPort} comment="BILLING_ISOLIR_HTTP"`,
    '',
    '# --- Blokir sisa traffic forward dari pelanggan terisolir (aktif: tanpa ini isolir hanya mengalihkan HTTP) ---',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR action=drop comment="BILLING_ISOLIR_BLOCK_REST" disabled=no',
    '',
    '# --- PPPoE: contoh memasukkan IP ke LIST_ISOLIR saat login (nama profil = isolir) ---',
    '# Jalankan sekali, atau salin ke on-up profil isolir di Winbox:',
    '# /ppp profile set [find name=isolir] on-up=\"/ip firewall address-list add list=LIST_ISOLIR address=\\$\\\"remote-address\\\" comment=\\$user timeout=23h\"',
    '',
  ];

  return {
    script: lines.join('\n'),
    appUrl: url,
    billingHost: hostname,
    billingIp,
    httpNatPort: redirectPort,
    httpsNatPort: null,
  };
}

/**
 * Script isolir sederhana untuk billing yang berjalan di CLOUD.
 * Asumsi: redirector billing (port isolir_redirect_port) terbuka dari publik.
 */
async function generateIsolirCloudScript(opts = {}) {
  const settings = getSettingsWithCache() || {};
  const rawHost = String(opts.host || settings.public_base_url || settings.app_url || '').trim();
  if (!rawHost) throw new Error('Isi domain/IP publik billing terlebih dahulu.');

  let url = null;
  try {
    url = new URL(/^https?:\/\//i.test(rawHost) ? rawHost : ('https://' + rawHost));
  } catch (e) {
    throw new Error('Domain/IP billing tidak valid.');
  }
  const hostname = url.hostname;
  const baseUrl = url.origin;
  let billingIps = [];
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(hostname)) {
    billingIps = [hostname];
  } else {
    try {
      const list = await dns.promises.resolve4(hostname);
      billingIps = (list || []).filter(Boolean);
    } catch (e) {}
    if (!billingIps.length) {
      try { billingIps = [await resolveIpv4(hostname)]; } catch (e) { billingIps = []; }
    }
  }
  if (!billingIps.length) throw new Error('IP publik billing tidak bisa di-resolve. Masukkan IP origin langsung.');
  const billingIp = billingIps[0];
  const cfRanges = ['104.16.', '104.17.', '104.18.', '104.19.', '104.20.', '104.21.', '104.22.', '104.23.', '104.24.', '104.25.', '104.26.', '104.27.', '172.64.', '172.65.', '172.66.', '172.67.', '162.158.', '173.245.', '103.21.', '103.22.', '103.31.', '141.101.', '108.162.', '190.93.', '188.114.', '197.234.', '198.41.', '131.0.72.'];
  const isCdn = billingIps.some(ip => cfRanges.some(p => ip.startsWith(p)));
  const redirectPort = Math.max(1, Math.min(65535, parseInt(opts.port, 10) || parseInt(settings.isolir_redirect_port, 10) || 8099));
  const profile = String(opts.profile || 'isolir').trim() || 'isolir';
  const isolirUrl = String(settings.isolir_portal_url || (baseUrl + '/isolated')).trim();

  const onUp = `/ip firewall address-list remove [find list=LIST_ISOLIR address=$\\"remote-address\\"]; /ip firewall address-list add list=LIST_ISOLIR address=$\\"remote-address\\" comment=$user timeout=23h`;
  const onDown = `/ip firewall address-list remove [find list=LIST_ISOLIR address=$\\"remote-address\\"]`;

  const lines = [
    '# ============================================================',
    '# ISOLIR PAGE — BILLING CLOUD (script sederhana)',
    '# Tempel di Terminal RouterOS. Ubah variabel di bawah bila perlu.',
    '# ============================================================',
    ...(isCdn ? [
      '# PERINGATAN: ' + hostname + ' memakai Cloudflare/CDN.',
      '# Port ' + redirectPort + ' biasanya TIDAK ikut diproxy Cloudflare.',
      '# Untuk NAT redirector, gunakan IP ORIGIN (DNS-only) atau pastikan',
      '# port ' + redirectPort + ' terbuka langsung di server origin.',
      '# ============================================================',
      ''
    ] : []),
    ':local billingIp "' + billingIp + '"',
    ':local isolirPort ' + redirectPort,
    ':local isolirProfile "' + profile + '"',
    '',
    '# --- Bersihkan rule lama buatan script ini ---',
    '/ip firewall nat remove [find comment~"ISOLIR_CLOUD_"]',
    '/ip firewall filter remove [find comment~"ISOLIR_CLOUD_"]',
    '/ip firewall address-list remove [find list=BILLING comment="BILLING_ISOLIR"]',
    '',
    '# --- Izinkan billing (semua IP hasil resolve) ---',
    ...billingIps.map(function (ip) { return '/ip firewall address-list add list=BILLING address=' + ip + ' comment="BILLING_ISOLIR"'; }),
    '',
    '# --- Hook profil PPPoE isolir ---',
    '/ppp profile set [find name=$isolirProfile] on-up="' + onUp + '" on-down="' + onDown + '"',
    '',
    '# --- DNS isolir diarahkan ke router ---',
    '/ip firewall nat add chain=dstnat protocol=udp dst-port=53 src-address-list=LIST_ISOLIR action=redirect to-ports=53 comment="ISOLIR_CLOUD_DNS_UDP"',
    '/ip firewall nat add chain=dstnat protocol=tcp dst-port=53 src-address-list=LIST_ISOLIR action=redirect to-ports=53 comment="ISOLIR_CLOUD_DNS_TCP"',
    '',
    '# --- HTTP pelanggan isolir -> redirector cloud ---',
    '/ip firewall nat add chain=dstnat protocol=tcp dst-port=80 src-address-list=LIST_ISOLIR dst-address-list=!BILLING action=dst-nat to-addresses=$billingIp to-ports=$isolirPort comment="ISOLIR_CLOUD_HTTP"',
    '',
    '# --- Filter ---',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR protocol=udp dst-port=53 action=accept comment="ISOLIR_CLOUD_DNS"',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR protocol=tcp dst-port=53 action=accept comment="ISOLIR_CLOUD_DNS_TCP"',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR dst-address-list=BILLING action=accept comment="ISOLIR_CLOUD_ALLOW_BILLING"',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR protocol=tcp dst-port=443 action=reject comment="ISOLIR_CLOUD_REJECT_HTTPS"',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR action=drop comment="ISOLIR_CLOUD_DROP"',
    '',
    '# ============================================================',
    '# CATATAN BILLING CLOUD',
    '# 1. Redirector billing harus bisa diakses: http://' + billingIp + ':' + redirectPort,
    '#    (buka port ' + redirectPort + ' di firewall/security group cloud).',
    '# 2. Di billing set ISOLIR_REDIRECT_URL=' + isolirUrl,
    '#    atau setting isolir_portal_url.',
    '# 3. Halaman isolir: ' + isolirUrl,
    '# 4. Jika pakai Cloudflare/CDN, pastikan IP edge yang dipakai ada di',
    '#    address-list BILLING, atau gunakan IP origin langsung.',
    '# ============================================================',
  ];
  return {
    script: lines.join('\n'),
    billingHost: hostname,
    billingIp,
    billingIps,
    isCdn,
    redirectPort,
    profile,
    isolirUrl,
    warning: isCdn ? ('Domain memakai Cloudflare/CDN. NAT redirector ke ' + billingIp + ':' + redirectPort + ' biasanya gagal — gunakan IP origin (DNS-only) atau buka port redirector di origin.') : ''
  };
}

const ISOLIR_ADDR_LIST = 'LIST_ISOLIR';
// Penanda entri address-list yang dikelola otomatis dari pengaturan RADIUS billing.
const ISOLIR_POOL_COMMENT = 'BILLING_ISOLIR_POOL';
// Variabel PPP RouterOS yang namanya memakai tanda hubung wajib diberi kutip.
const ROS_REMOTE_ADDRESS = '$"remote-address"';

/**
 * Rentang IP isolir dari Pengaturan RADIUS billing (radius_isolir_ip_pool_start/end)
 * dalam format address-list MikroTik ("a-b"). Null jika isolir memakai mode reject
 * atau rentang tidak valid. Dengan ini LIST_ISOLIR otomatis mengikuti pool isolir billing,
 * tanpa perlu mengubah script secara manual.
 */
function getIsolirPoolAddressRange(settings = {}) {
  const action = String(settings.radius_isolir_action || 'pool').trim() || 'pool';
  if (action === 'reject') return null;
  const start = String(settings.radius_isolir_ip_pool_start || '10.10.99.2').trim();
  const end = String(settings.radius_isolir_ip_pool_end || '10.10.99.254').trim();
  const a = _ipInt(start);
  const b = _ipInt(end);
  if (a === null || b === null || a > b) return null;
  return a === b ? start : `${start}-${end}`;
}

/**
 * Sinkronkan entri LIST_ISOLIR (comment BILLING_ISOLIR_POOL) dengan rentang pool isolir billing.
 * Idempotent: entri lama yang rentangnya berbeda diganti, entri yang sudah sesuai dibiarkan.
 */
async function ensureIsolirPoolAddressList(conn, settings = {}) {
  const range = getIsolirPoolAddressRange(settings);
  const menu = conn.client.menu('/ip/firewall/address-list');
  const rows = await menu.get();
  const managed = (Array.isArray(rows) ? rows : []).filter((e) =>
    String(e.list || '') === ISOLIR_ADDR_LIST && String(e.comment || '') === ISOLIR_POOL_COMMENT
  );
  let kept = false;
  let changed = false;
  for (const e of managed) {
    const id = e['.id'] || e.id;
    if (range && !kept && String(e.address || '') === range) {
      kept = true;
      if (['yes', 'true'].includes(String(e.disabled || '').toLowerCase()) && id) {
        await menu.set({ disabled: 'no' }, id);
        changed = true;
      }
      continue;
    }
    if (id) {
      await menu.remove(id);
      changed = true;
    }
  }
  if (range && !kept) {
    await menu.add({ list: ISOLIR_ADDR_LIST, address: range, comment: ISOLIR_POOL_COMMENT });
    changed = true;
  }
  return { range, changed };
}

/** Nama profil PPPoE isolir yang dipakai pelanggan di router ini (distinct dari DB). */
function getDistinctIsolirProfilesForRouter(routerId) {
  const rid = Number(routerId);
  if (!Number.isFinite(rid) || rid <= 0) return ['isolir'];
  const rows = db.prepare(`
    SELECT DISTINCT TRIM(COALESCE(isolir_profile, '')) AS n
    FROM customers
    WHERE router_id IS ? AND TRIM(COALESCE(pppoe_username, '')) != ''
  `).all(rid);
  const names = new Set();
  for (const r of rows || []) {
    const n = String(r.n || '').trim();
    names.add(n || 'isolir');
  }
  if (names.size === 0) names.add('isolir');
  return [...names];
}

/**
 * Pasang on-up / on-down di profil PPPoE (mis. isolir) agar IP pelanggan masuk address-list LIST_ISOLIR
 * saat login — supaya NAT/firewall "halaman isolir" berlaku untuk trafik internet mereka.
 * @param {object|null} reuseConn - hasil getConnection() jika sudah terbuka (mis. dari setupIsolirFirewall).
 */
async function ensurePppProfileIsolirAddressListHook(profileName, routerId = null, reuseConn = null) {
  const name = String(profileName || 'isolir').trim() || 'isolir';
  let conn = reuseConn;
  let ownConn = false;
  try {
    if (!conn) {
      conn = await getConnection(routerId);
      ownConn = true;
    }
    const menu = conn.client.menu('/ppp/profile');
    const rows = await menu.get();
    const list = Array.isArray(rows) ? rows : [];
    const prof = list.find((r) => String(r.name || '') === name);
    if (!prof) {
      const msg = `Profil PPPoE "${name}" tidak ada di router (buat profil isolir di MikroTik atau samakan nama dengan isolir_profile pelanggan).`;
      logger.warn(`[MikroTik] ${msg}`);
      return { ok: false, profile: name, message: msg };
    }
    const id = prof['.id'] || prof.id;
    if (!id) {
      return { ok: false, profile: name, message: 'ID profil tidak ditemukan' };
    }

    let onUp = prof['on-up'] != null ? String(prof['on-up']) : (prof.onUp != null ? String(prof.onUp) : '');
    let onDown = prof['on-down'] != null ? String(prof['on-down']) : (prof.onDown != null ? String(prof.onDown) : '');
    onUp = onUp.trim();
    onDown = onDown.trim();

    // Perbaiki hook lama yang memakai $remote-address tanpa kutip (tidak valid di RouterOS).
    const fixRa = (txt) => txt.replace(/\$remote-address/g, () => ROS_REMOTE_ADDRESS);
    onUp = fixRa(onUp);
    onDown = fixRa(onDown);

    const hookUp =
      `/ip firewall address-list remove [find list=${ISOLIR_ADDR_LIST} address=${ROS_REMOTE_ADDRESS}]; ` +
      `/ip firewall address-list add list=${ISOLIR_ADDR_LIST} address=${ROS_REMOTE_ADDRESS} comment=$user timeout=23h`;
    const hookDown = `/ip firewall address-list remove [find list=${ISOLIR_ADDR_LIST} address=${ROS_REMOTE_ADDRESS}]`;

    const addSnip = `address-list add list=${ISOLIR_ADDR_LIST}`;
    const remSnip = `remove [find list=${ISOLIR_ADDR_LIST}`;
    if (!onUp.includes(addSnip)) {
      onUp = onUp ? `${onUp}; ${hookUp}` : hookUp;
    }
    if (!onDown.includes(remSnip)) {
      onDown = onDown ? `${onDown}; ${hookDown}` : hookDown;
    }

    await menu.set({ 'on-up': onUp, 'on-down': onDown }, id);
    logger.info(`[MikroTik] Profil PPPoE "${name}": on-up/on-down diset untuk ${ISOLIR_ADDR_LIST} (isolir portal).`);
    return { ok: true, profile: name, message: `Profil "${name}" memasukkan IP ke ${ISOLIR_ADDR_LIST} saat PPP login.` };
  } catch (e) {
    logger.error(`[MikroTik] ensurePppProfileIsolirAddressListHook(${name}):`, e);
    return { ok: false, profile: name, message: e.message || String(e) };
  } finally {
    if (ownConn && conn && conn.api) conn.api.close();
  }
}

// --- FIREWALL & ISOLIR STATIC IP ---
async function setupIsolirFirewall(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const settings = getSettingsWithCache() || {};
    const { billingIp, redirectPort } = await resolveIsolirPortalTarget(settings);

    // Keep an exact, managed server entry in BILLING so the allow and NAT exclusions work on new routers.
    const addressListMenu = conn.client.menu('/ip/firewall/address-list');
    const addressEntries = await addressListMenu.get();
    const billingAddress = (Array.isArray(addressEntries) ? addressEntries : []).find((entry) =>
      String(entry.list || '') === 'BILLING' && String(entry.address || '') === billingIp
    );
    if (!billingAddress) {
      await addressListMenu.add({
        list: 'BILLING',
        address: billingIp,
        comment: 'OPEN_ISP_BILLING_PORTAL',
      });
    } else if (['yes', 'true'].includes(String(billingAddress.disabled || '').toLowerCase())) {
      const id = billingAddress['.id'] || billingAddress.id;
      if (id) await addressListMenu.set({ disabled: 'no' }, id);
    }

    // LIST_ISOLIR otomatis memuat rentang pool isolir dari Pengaturan RADIUS billing.
    let poolSync = null;
    try {
      poolSync = await ensureIsolirPoolAddressList(conn, settings);
    } catch (e) {
      logger.warn(`[MikroTik] Sinkron pool isolir ke ${ISOLIR_ADDR_LIST} gagal: ${e.message}`);
    }

    // 1. HTTP-only NAT; HTTPS is intentionally left unchanged because the redirector is plain HTTP.
    const natMenu = conn.client.menu('/ip/firewall/nat');
    const ensureNat = async (comment, dstPort, toPort) => {
      const desired = {
        chain: 'dstnat',
        'src-address-list': 'LIST_ISOLIR',
        'dst-address-list': '!BILLING',
        protocol: 'tcp',
        'dst-port': String(dstPort),
        action: 'dst-nat',
        'to-addresses': billingIp,
        'to-ports': String(toPort),
        disabled: 'no',
        comment,
      };

      const ex = await natMenu.where('comment', comment).get();
      if (ex && ex.length > 0) {
        const id = ex[0]['.id'] || ex[0].id;
        await natMenu.set(desired, id);
        return;
      }
      if (comment === 'BILLING_API_ISOLIR_HTTP') {
        const legacy = await natMenu.where('comment', 'ISOLIR_REDIRECT').get();
        if (legacy && legacy.length > 0) {
          const id = legacy[0]['.id'] || legacy[0].id;
          await natMenu.set(desired, id);
          return;
        }
      }
      await natMenu.add(desired);
    };

    await ensureNat('BILLING_API_ISOLIR_HTTP', 80, String(redirectPort));

    const filterMenu = conn.client.menu('/ip/firewall/filter');
    let blockRows = await filterMenu.where('comment', 'BLOCK_ISOLIR').get();
    let blockId = blockRows[0] ? (blockRows[0]['.id'] || blockRows[0].id) : null;

    if (!blockId) {
      const filterRows = await filterMenu.get();
      const firstForward = (Array.isArray(filterRows) ? filterRows : []).find((rule) => rule.chain === 'forward');
      const firstForwardId = firstForward && (firstForward['.id'] || firstForward.id);
      const blockRule = {
        chain: 'forward',
        'src-address-list': 'LIST_ISOLIR',
        action: 'drop',
        comment: 'BLOCK_ISOLIR',
        disabled: 'no',
      };
      if (firstForwardId) blockRule['place-before'] = firstForwardId;
      await filterMenu.add(blockRule);
      blockRows = await filterMenu.where('comment', 'BLOCK_ISOLIR').get();
      blockId = blockRows[0] ? (blockRows[0]['.id'] || blockRows[0].id) : null;
    }
    if (blockId) {
      await filterMenu.set({
        chain: 'forward',
        'src-address-list': 'LIST_ISOLIR',
        action: 'drop',
        disabled: 'no',
        comment: 'BLOCK_ISOLIR',
      }, blockId);
    }

    const insertBeforeBlock = async (comment, fields) => {
      if (!blockId) return;
      const ex = await filterMenu.where('comment', comment).get();
      if (ex && ex.length > 0) {
        const id = ex[0]['.id'] || ex[0].id;
        if (id) await filterMenu.set({ ...fields, disabled: 'no', comment }, id);
        return;
      }
      await filterMenu.add({ ...fields, disabled: 'no', comment, 'place-before': blockId });
    };

    await insertBeforeBlock('BILLING_API_ISOLIR_DNS', {
      chain: 'forward',
      'src-address-list': 'LIST_ISOLIR',
      protocol: 'udp',
      'dst-port': '53',
      action: 'accept',
    });
    await insertBeforeBlock('BILLING_API_ISOLIR_DNS_TCP', {
      chain: 'forward',
      'src-address-list': 'LIST_ISOLIR',
      protocol: 'tcp',
      'dst-port': '53',
      action: 'accept',
    });
    if (billingIp) {
      await insertBeforeBlock('BILLING_API_ISOLIR_ALLOW', {
        chain: 'forward',
        'src-address-list': 'LIST_ISOLIR',
        'dst-address-list': 'BILLING',
        action: 'accept',
      });
    }

    const hookResults = [];
    for (const pname of getDistinctIsolirProfilesForRouter(routerId)) {
      hookResults.push(await ensurePppProfileIsolirAddressListHook(pname, routerId, conn));
    }
    const okNames = hookResults.filter((h) => h.ok).map((h) => h.profile).join(', ');
    const bad = hookResults.filter((h) => !h.ok);
    const warn = bad.length
      ? ` Perhatian: ${bad.map((h) => `${h.profile} (${h.message})`).join('; ')}`
      : '';

    return {
      success: true,
      message: `Firewall isolir + NAT siap. ${poolSync && poolSync.range ? `Pool isolir ${poolSync.range} masuk ${ISOLIR_ADDR_LIST}. ` : ''}Profil PPPoE di-hook ke ${ISOLIR_ADDR_LIST}: ${okNames || '-'}.${warn}`,
      hooks: hookResults,
    };
  } catch (e) {
    logger.error('Error setupIsolirFirewall:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

// ─── 1-KLIK: IP POOL + PROFIL PPP + FIREWALL/NAT ISOLIR (+ opsional RADIUS client) ──────────
function _ipInt(ip) {
  const p = String(ip || '').trim().split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const o of p) {
    if (!/^\d{1,3}$/.test(o) || Number(o) > 255) return null;
    n = n * 256 + Number(o);
  }
  return n;
}
function _intIp(n) { return [(n / 16777216) & 255, (n / 65536) & 255, (n / 256) & 255, n & 255].join('.'); }

/** Rentang pool MikroTik dari start-end; IP gateway di dalam rentang dikeluarkan (jadi dua rentang). */
function buildPoolRanges(startIp, endIp, excludeIp = '') {
  const a = _ipInt(startIp), b = _ipInt(endIp), x = _ipInt(excludeIp);
  if (a === null || b === null || a > b) throw new Error(`Rentang IP tidak valid: ${startIp} - ${endIp}`);
  if (x !== null && x >= a && x <= b) {
    const parts = [];
    if (x > a) parts.push(`${_intIp(a)}-${_intIp(x - 1)}`);
    if (x < b) parts.push(`${_intIp(x + 1)}-${_intIp(b)}`);
    if (!parts.length) throw new Error('Rentang IP hanya berisi IP gateway');
    return parts.join(',');
  }
  return `${_intIp(a)}-${_intIp(b)}`;
}

/**
 * Setup jaringan PPPoE lengkap lewat API (idempotent, aman dijalankan berulang):
 *  1. IP pool PPPoE (radius_framed_pool) & pool isolir (radius_isolir_pool)
 *  2. Profil PPP: default (hanya isi yang kosong), profil isolir, dan (opsional) profil tiap paket
 *  3. Firewall filter + NAT + address-list isolir, hook on-up/on-down (setupIsolirFirewall)
 *  4. (opsional) RADIUS client + /ppp aaa + autentikasi PPPoE server pap,chap
 * Pool/profil yang sudah ada TIDAK ditimpa; hanya kolom kosong yang diisi.
 */
async function setupPppoeNetwork(routerId = null, opts = {}) {
  const steps = [];
  const add = (name, status, detail) => steps.push({ name, status, detail });
  const S = getSettingsWithCache() || {};
  const gv = (k, d) => (S[k] !== undefined && S[k] !== null && String(S[k]).trim() !== '') ? String(S[k]).trim() : d;
  let conn = null;
  try {
    conn = await getConnection(routerId);

    // ----- nilai dari pengaturan billing -----
    const poolName = gv('radius_framed_pool', 'pool-pppoe');
    const gw = gv('radius_ip_gateway', '172.16.10.1');
    const pStart = gv('radius_ip_pool_start', '172.16.0.2');
    const pEnd = gv('radius_ip_pool_end', '172.16.15.254');
    const iPoolName = gv('radius_isolir_pool', 'isolir');
    const iStart = gv('radius_isolir_ip_pool_start', '10.10.99.2');
    const iEnd = gv('radius_isolir_ip_pool_end', '10.10.99.254');
    const iRate = gv('radius_isolir_rate_limit', '512k/512k');
    const iStartInt = _ipInt(iStart);
    if (iStartInt === null) throw new Error('Rentang IP pool isolir tidak valid di pengaturan RADIUS');
    const iGw = _intIp(iStartInt - 1);   // 10.10.99.2 -> gateway 10.10.99.1

    // ----- 1. IP POOL -----
    const poolMenu = conn.client.menu('/ip/pool');
    const poolRows = await poolMenu.get();
    const ensurePool = async (name, ranges) => {
      const ex = (Array.isArray(poolRows) ? poolRows : []).find((r) => String(r.name || '') === name);
      if (!ex) {
        await poolMenu.add({ name, ranges });
        add(`IP Pool "${name}"`, 'ok', `dibuat: ${ranges}`);
      } else if (String(ex.ranges || '') !== ranges) {
        if (opts.overwritePools) {
          await poolMenu.set({ ranges }, ex['.id'] || ex.id);
          add(`IP Pool "${name}"`, 'ok', `rentang diperbarui: ${ex.ranges} → ${ranges}`);
        } else {
          add(`IP Pool "${name}"`, 'skip', `sudah ada dengan rentang ${ex.ranges} (tidak ditimpa; rentang billing: ${ranges})`);
        }
      } else {
        add(`IP Pool "${name}"`, 'skip', `sudah ada (${ranges})`);
      }
    };
    await ensurePool(poolName, buildPoolRanges(pStart, pEnd, gw));
    await ensurePool(iPoolName, buildPoolRanges(iStart, iEnd, iGw));

    // ----- 2. PROFIL PPP -----
    const profMenu = conn.client.menu('/ppp/profile');
    const profRows = await profMenu.get();
    const profiles = Array.isArray(profRows) ? profRows : [];
    const ensureProfile = async (name, desired) => {
      const ex = profiles.find((r) => String(r.name || '') === name);
      if (!ex) {
        await profMenu.add({ name, ...desired });
        profiles.push({ name, ...desired });
        add(`Profil PPP "${name}"`, 'ok', 'dibuat');
        return;
      }
      // isi hanya kolom yang masih kosong; yang sudah dikonfigurasi tidak diubah
      const fill = {};
      for (const k of ['local-address', 'remote-address']) {
        if (desired[k] && !String(ex[k] || '').trim()) fill[k] = desired[k];
      }
      if (Object.keys(fill).length) {
        await profMenu.set(fill, ex['.id'] || ex.id);
        Object.assign(ex, fill);
        add(`Profil PPP "${name}"`, 'ok', `melengkapi: ${Object.entries(fill).map(([k, v]) => `${k}=${v}`).join(', ')}`);
      } else {
        add(`Profil PPP "${name}"`, 'skip', 'sudah lengkap');
      }
    };
    await ensureProfile('default', { 'local-address': gw, 'remote-address': poolName });

    const isolirNames = getDistinctIsolirProfilesForRouter(routerId);
    for (const nm of isolirNames) {
      await ensureProfile(nm, {
        'local-address': iGw,
        'remote-address': iPoolName,
        'rate-limit': iRate,
        'dns-server': iGw,
        comment: 'ArD.net: profil isolir'
      });
    }

    if (opts.packages !== false) {
      const rid = Number(routerId);
      const pk = db.prepare('SELECT name, speed_up, speed_down, router_id FROM packages WHERE COALESCE(is_active,1)=1').all()
        .filter((r) => !r.router_id || !Number.isFinite(rid) || rid <= 0 || Number(r.router_id) === rid);
      for (const p of pk) {
        const nm = String(p.name || '').trim();
        if (!nm || isolirNames.includes(nm)) continue;
        const d = { 'local-address': gw, 'remote-address': poolName };
        if (Number(p.speed_up) > 0 && Number(p.speed_down) > 0) d['rate-limit'] = `${Number(p.speed_up)}M/${Number(p.speed_down)}M`;
        await ensureProfile(nm, d);
      }
    }

    // ----- 3. FIREWALL FILTER + NAT + ADDRESS-LIST ISOLIR -----
    try {
      const fw = await setupIsolirFirewall(routerId);
      add('Firewall filter, NAT & address-list isolir', 'ok', fw.message || 'siap');
    } catch (e) {
      add('Firewall filter, NAT & address-list isolir', 'error', e.message || String(e));
    }

    // ----- 4. RADIUS (opsional) -----
    if (opts.radius) {
      try {
        const { billingIp } = await resolveIsolirPortalTarget(S);
        const secret = gv('radius_secret', 'secret123');
        const radMenu = conn.client.menu('/radius');
        const radRows = await radMenu.get();
        const exr = (Array.isArray(radRows) ? radRows : []).find((r) =>
          String(r.address || '') === billingIp && String(r.service || '').split(',').includes('ppp'));
        if (!exr) {
          await radMenu.add({
            service: 'ppp', address: billingIp, secret,
            'authentication-port': gv('radius_auth_port', '1812'),
            'accounting-port': gv('radius_acct_port', '1813'),
            timeout: '3s', comment: 'ArD.net-Billing-RADIUS'
          });
          add('RADIUS client', 'ok', `ditambahkan → ${billingIp}`);
        } else if (String(exr.secret || '') !== secret) {
          await radMenu.set({ secret }, exr['.id'] || exr.id);
          add('RADIUS client', 'ok', `secret disamakan dengan billing (${billingIp})`);
        } else {
          add('RADIUS client', 'skip', `sudah ada (${billingIp})`);
        }
        await conn.api.send(['/ppp/aaa/set', '=use-radius=yes', '=accounting=yes', '=interim-update=1m']);
        add('/ppp aaa', 'ok', 'use-radius=yes, accounting=yes, interim-update=1m');
        const srv = await conn.api.send(['/interface/pppoe-server/server/print', '=.proplist=.id,service-name,authentication']);
        let changed = 0;
        for (const r of (Array.isArray(srv) ? srv : [])) {
          const auth = String(r.authentication || '');
          if (/mschap/i.test(auth)) {
            await conn.api.send(['/interface/pppoe-server/server/set', `=.id=${r['.id']}`, '=authentication=pap,chap']);
            changed++;
          }
        }
        add('PPPoE server (autentikasi)', changed ? 'ok' : 'skip',
          changed ? `${changed} server diubah ke pap,chap (RADIUS billing tidak mendukung MS-CHAP)` : 'sudah pap/chap atau tidak ada PPPoE server');
      } catch (e) {
        add('RADIUS', 'error', e.message || String(e));
      }
    }

    const errors = steps.filter((x) => x.status === 'error').length;
    return {
      success: errors === 0,
      message: errors === 0
        ? `Setup selesai (${steps.filter((x) => x.status === 'ok').length} diterapkan, ${steps.filter((x) => x.status === 'skip').length} dilewati).`
        : `Setup selesai dengan ${errors} langkah gagal — lihat rincian.`,
      steps
    };
  } catch (e) {
    logger.error('Error setupPppoeNetwork:', e);
    add('Koneksi / persiapan', 'error', e.message || String(e));
    return { success: false, message: e.message || String(e), steps };
  } finally {
    if (conn && conn.api) { try { conn.api.close(); } catch (_) {} }
  }
}

async function manageStaticIp(data, routerId = null) {
  const { ip, name, limit, isolate } = data;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    
    // 1. Manage Simple Queue for Bandwidth
    const queueMenu = conn.client.menu('/queue/simple');
    const existingQueue = await queueMenu.where('target', `${ip}/32`).get();
    const safeName = String(name || '').trim().replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 40) || String(ip || '').trim();
    
    const queueData = {
      name: `CUST-${safeName}`,
      target: `${ip}/32`,
      'max-limit': limit || '5M/5M',
      comment: `Managed by Billing - ${String(name || '').trim()}`
    };

    if (existingQueue.length > 0) {
      await queueMenu.set(queueData, existingQueue[0]['.id']);
    } else {
      await queueMenu.add(queueData);
    }

    // 2. Manage Address List for Isolation
    const addrListMenu = conn.client.menu('/ip/firewall/address-list');
    const existingEntry = await addrListMenu.where('address', ip).where('list', 'LIST_ISOLIR').get();

    if (isolate) {
      if (existingEntry.length === 0) {
        await addrListMenu.add({ list: 'LIST_ISOLIR', address: ip, comment: name });
      }
    } else {
      if (existingEntry.length > 0) {
        await addrListMenu.remove(existingEntry[0]['.id']);
      }
    }

    return true;
  } catch (e) {
    logger.error('Error manageStaticIp:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function removeStaticIp(ip, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    
    // Remove Queue
    const queueMenu = conn.client.menu('/queue/simple');
    const queues = await queueMenu.where('target', `${ip}/32`).get();
    for (const q of queues) await queueMenu.remove(q['.id']);

    // Remove from Address List
    const addrListMenu = conn.client.menu('/ip/firewall/address-list');
    const entries = await addrListMenu.where('address', ip).where('list', 'LIST_ISOLIR').get();
    for (const e of entries) await addrListMenu.remove(e['.id']);

    return true;
  } catch (e) {
    logger.error('Error removeStaticIp:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

function stripAnsi(str) {
  if (!str || typeof str !== 'string') return '';
  return str.replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '');
}

async function getLiveMikrotikExportViaSsh(host, user, password, port = 22, timeoutMs = 30000) {
  const { Client } = require('ssh2');
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let output = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { conn.end(); } catch {}
        reject(new Error(`Timeout (${timeoutMs}ms) saat mengambil export langsung dari MikroTik`));
      }
    }, timeoutMs);

    conn.on('ready', () => {
      conn.exec('/export compact', (err, stream) => {
        if (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            try { conn.end(); } catch {}
            reject(err);
          }
          return;
        }

        stream.on('data', (data) => {
          output += data.toString('utf8');
        });

        stream.stderr.on('data', (data) => {
          output += data.toString('utf8');
        });

        stream.on('close', (code) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            try { conn.end(); } catch {}
            const cleaned = stripAnsi(output).trim();
            if (cleaned.length > 200) {
              resolve(cleaned);
            } else {
              reject(new Error('Hasil export MikroTik terlalu pendek atau kosong'));
            }
          }
        });
      });
    });

    conn.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        try { conn.end(); } catch {}
        reject(err);
      }
    });

    conn.connect({
      host,
      port: Number(port) || 22,
      username: user,
      password,
      readyTimeout: 10000,
      keepaliveInterval: 5000
    });
  });
}

async function getBackup(routerId = null) {
  try {
    const rid = (routerId && routerId !== 'all') ? String(routerId) : null;
    let router = null;
    if (rid) {
      router = db.prepare('SELECT * FROM routers WHERE id = ?').get(rid);
    }
    if (!router) {
      router = db.prepare('SELECT * FROM routers WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
    }

    const routerName = router ? router.name : 'MikroTik';
    const routerHost = router ? router.host : '192.168.8.1';
    const routerUser = router ? router.user : 'billing';
    const routerPass = router ? router.password : '060111';
    const sshPort = Number(router?.ssh_port || 22);

    // 1. PRIORITAS UTAMA: Tarik LIVE /export compact langsung dari console MikroTik via SSH
    try {
      logger.info(`[getBackup] Mencoba menarik LIVE backup RSC langsung dari MikroTik (${routerHost}:${sshPort})...`);
      const liveRsc = await getLiveMikrotikExportViaSsh(routerHost, routerUser, routerPass, sshPort, 25000);
      if (liveRsc && liveRsc.length > 300) {
        logger.info(`[getBackup] Berhasil menarik LIVE backup RSC langsung dari MikroTik (${liveRsc.length} bytes).`);
        return liveRsc;
      }
    } catch (sshErr) {
      logger.warn(`[getBackup] Live export via SSH tidak aktif atau gagal (${sshErr.message}). Beralih ke fallback file tersimpan / database...`);
    }

    // 2. FALLBACK KEDUA: Jika router 1 (atau default) dan file hasil kurasi ROS7 tersedia di server
    const ros7RscPath = path.join(__dirname, '..', 'backup_rb4011_ros7_ready.rsc');
    const baseRscPath = path.join(__dirname, '..', 'backup_rb4011.rsc');

    if ((!rid || rid === '1') && fs.existsSync(ros7RscPath)) {
      const savedContent = fs.readFileSync(ros7RscPath, 'utf8');
      if (savedContent && savedContent.length > 500) {
        return savedContent;
      }
    } else if ((!rid || rid === '1') && fs.existsSync(baseRscPath)) {
      const savedContent = fs.readFileSync(baseRscPath, 'utf8');
      if (savedContent && savedContent.length > 500) {
        return savedContent;
      }
    }

    // 3. FALLBACK KETIGA: Generate dinamis dari Database Billing (IP Pools, Secrets, Profiles, Queues, Isolir)
    const nowStr = new Date().toISOString().replace('T', ' ').slice(0, 19);

    const rscLines = [];
    rscLines.push(`# ===================================================`);
    rscLines.push(`# ArD.net MIKROTIK RSC BACKUP EXPORT`);
    rscLines.push(`# Router   : ${routerName} (${routerHost})`);
    rscLines.push(`# Tanggal  : ${nowStr}`);
    rscLines.push(`# Format   : RouterOS Script (.rsc) ROS7 Ready`);
    rscLines.push(`# Generator: ArD.net Billing System`);
    rscLines.push(`# ===================================================\n`);

    // 1. IP Pools
    rscLines.push(`/ip pool`);
    rscLines.push(`add name=pool-pppoe ranges=192.168.10.10-192.168.10.250`);
    rscLines.push(`add name=pool-hotspot ranges=192.168.100.10-192.168.100.250`);
    rscLines.push(`add name=isolir ranges=192.168.205.10-192.168.205.250\n`);

    // 2. PPP Profiles dari packages
    const packages = db.prepare('SELECT * FROM packages WHERE is_active = 1').all();
    rscLines.push(`/ppp profile`);
    rscLines.push(`add local-address=192.168.205.1 name=isolir rate-limit=2k/2k remote-address=isolir`);
    for (const pkg of packages) {
      const up = Number(pkg.speed_up || 0) || 0;
      const down = Number(pkg.speed_down || 0) || 0;
      const rateLimit = (up > 0 && down > 0) ? `${Math.round(up/1000)}M/${Math.round(down/1000)}M` : '5M/5M';
      rscLines.push(`add local-address=192.168.10.1 name="${pkg.name}" rate-limit="${rateLimit}" remote-address=pool-pppoe`);
    }
    rscLines.push('');

    // 3. PPP Secrets dari database customers
    const pppCustomers = db.prepare("SELECT * FROM customers WHERE connection_type = 'pppoe' AND pppoe_username IS NOT NULL AND pppoe_username != ''").all();
    if (pppCustomers.length > 0) {
      rscLines.push(`/ppp secret`);
      for (const c of pppCustomers) {
        const pkg = packages.find(p => p.id === c.package_id);
        const profile = (c.status === 'suspended' || c.status === 'isolated') ? (c.isolir_profile || 'isolir') : (pkg ? pkg.name : 'default');
        const pass = c.pppoe_password || c.pppoe_username;
        let parts = [`add name="${c.pppoe_username}" password="${pass}" profile="${profile}" service=pppoe`];
        if (c.name) parts.push(`comment="${c.name.replace(/"/g, '')} - ${c.phone || ''}"`);
        if (c.status === 'inactive') parts.push(`disabled=yes`);
        rscLines.push(parts.join(' '));
      }
      rscLines.push('');
    }

    // 4. Hotspot Profiles & Users
    rscLines.push(`/ip hotspot user profile`);
    rscLines.push(`add name=default shared-users=1`);
    for (const pkg of packages) {
      const up = Number(pkg.speed_up || 0) || 0;
      const down = Number(pkg.speed_down || 0) || 0;
      const rateLimit = (up > 0 && down > 0) ? `${Math.round(up/1000)}M/${Math.round(down/1000)}M` : '5M/5M';
      rscLines.push(`add name="${pkg.name}" rate-limit="${rateLimit}" shared-users=1`);
    }
    rscLines.push('');

    const hotspotCustomers = db.prepare("SELECT * FROM customers WHERE connection_type = 'hotspot' AND hotspot_username IS NOT NULL AND hotspot_username != ''").all();
    if (hotspotCustomers.length > 0) {
      rscLines.push(`/ip hotspot user`);
      for (const c of hotspotCustomers) {
        const pkg = packages.find(p => p.id === c.package_id);
        const profile = pkg ? pkg.name : 'default';
        const pass = c.hotspot_password || c.hotspot_username;
        rscLines.push(`add name="${c.hotspot_username}" password="${pass}" profile="${profile}" comment="${c.name.replace(/"/g, '')}"`);
      }
      rscLines.push('');
    }

    // 5. Static IP Queues
    const staticCustomers = db.prepare("SELECT * FROM customers WHERE connection_type = 'static' AND static_ip IS NOT NULL AND static_ip != ''").all();
    if (staticCustomers.length > 0) {
      rscLines.push(`/queue simple`);
      for (const c of staticCustomers) {
        const pkg = packages.find(p => p.id === c.package_id);
        const up = Number(pkg?.speed_up || 0) || 0;
        const down = Number(pkg?.speed_down || 0) || 0;
        const rateLimit = (up > 0 && down > 0) ? `${Math.round(up/1000)}M/${Math.round(down/1000)}M` : '5M/5M';
        rscLines.push(`add name="QUEUE_${c.name.replace(/"/g, '')}" target="${c.static_ip}/32" max-limit="${rateLimit}" comment="${c.name.replace(/"/g, '')}"`);
      }
      rscLines.push('');
    }

    // 6. Routing & Isolir Rules (ROS7 Ready)
    rscLines.push(`/routing table\nadd disabled=no fib name=isolir\n`);
    rscLines.push(`/ip route rule\nadd src-address=192.168.205.0/24 table=isolir\n`);
    rscLines.push(`/ip firewall nat\nadd action=masquerade chain=srcnat comment="NAT MASQUERADE DEFAULT" out-interface-list=WAN\n`);

    return rscLines.join('\r\n');
  } catch (err) {
    logger.error(`[getBackup] Error generating backup: ${err.message}`);
    return `# Gagal generate backup RSC: ${err.message}\r\n`;
  }
}


// ─── KOMPATIBILITAS AI / SELF-HEALING ───────────────────────────────────────
async function getActivePppoeUsers() {
  const map = await getActivePppoeSessionsMap();
  const out = [];
  map.forEach((v, user) => out.push({
    user,
    address: v.ip || '',
    uptime: v.uptime || '',
    callerId: v.callerId || '',
    routerId: v.routerId ?? null,
    routerName: v.routerName || ''
  }));
  return out;
}

async function isolateCustomerPppoe(routerId, username, opts = {}) {
  const profile = String(opts.pppoeProfile || 'ISOLIR');
  await setPppoeProfile(username, profile, routerId ?? null);
  await kickPppoeUser(username, routerId ?? null).catch(() => {});
  return true;
}

async function unisolateCustomerPppoe(routerId, username) {
  const name = String(username || '').trim();
  if (!name) return false;
  const row = db.prepare(`
    SELECT p.name as package_name
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    WHERE c.pppoe_username = ? COLLATE NOCASE
    LIMIT 1
  `).get(name);
  const profile = row && row.package_name ? row.package_name : 'default';
  await setPppoeProfile(name, profile, routerId ?? null);
  return true;
}

// ─── Pembantu berbasis username (dipakai aplikasi mobile teknisi & provisioning ONU) ───
function _clearSecretCache(routerId) {
  listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
  listCache.delete(cacheKey(routerId, 'pppoeActive'));
}

async function _withSecret(username, routerId, fn) {
  const name = String(username || '').trim();
  if (!name) throw new Error('Username PPPoE tidak valid');
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const menu = conn.client.menu('/ppp/secret');
    const rows = await menu.where('name', name).get();
    return await fn(menu, rows && rows[0] ? rows[0] : null, name);
  } finally {
    if (conn && conn.api) { try { conn.api.close(); } catch (_) {} }
    _clearSecretCache(routerId);
  }
}

async function addPppoeUser(username, password, profile = 'default', routerId = null, opts = {}) {
  return _withSecret(username, routerId, async (menu, found, name) => {
    if (found) throw new Error(`User PPPoE ${name} sudah ada di MikroTik`);
    const data = { name, password: String(password || ''), service: 'pppoe', profile: profile || 'default' };
    if (opts && opts.comment) data.comment = String(opts.comment);
    return menu.add(data);
  });
}

async function updatePppoeUser(username, data = {}, routerId = null) {
  return _withSecret(username, routerId, async (menu, found, name) => {
    if (!found) throw new Error(`User PPPoE ${name} tidak ditemukan di MikroTik`);
    return menu.set(data, found['.id'] || found.id);
  });
}

async function deletePppoeUser(username, routerId = null) {
  return _withSecret(username, routerId, async (menu, found) => {
    if (!found) return false;
    await menu.remove(found['.id'] || found.id);
    return true;
  });
}

async function upsertPppoeSecret(routerId, data = {}) {
  return _withSecret(data.name, routerId, async (menu, found, name) => {
    if (found) {
      const { name: _n, ...rest } = data;
      return menu.set(rest, found['.id'] || found.id);
    }
    return menu.add({ service: 'pppoe', ...data, name });
  });
}

// Koneksi sekali pakai: write(path, params) lalu otomatis ditutup
async function getApiConnection(routerId = null) {
  const conn = await getConnection(routerId);
  return {
    write: async (path, params = []) => {
      try { return await conn.api.send([path, ...params]); }
      finally { try { conn.api.close(); } catch (_) {} }
    },
    close: () => { try { conn.api.close(); } catch (_) {} }
  };
}


// ─── Setup Hotspot MikroTik: generate skrip + cek apakah router sudah sesuai billing ───
const HS_MARK = 'BILLING_HS';
const HS_SERVER = 'hs-billing';
const HS_PROFILE = 'billing-hs';
const HS_POOL = 'hs-billing-pool';

function _hsNet(cidr) {
  const [ip, bitsRaw] = String(cidr || '').split('/');
  const bits = Number(bitsRaw);
  const i = _ipInt(ip);
  if (i === null || !Number.isFinite(bits) || bits < 0 || bits > 30) return null;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const net = (i & mask) >>> 0;
  return [(net >>> 24) & 255, (net >>> 16) & 255, (net >>> 8) & 255, net & 255].join('.') + '/' + bits;
}

function _hsOpts(opts = {}) {
  const iface = String(opts.interface || 'bridge').trim();
  const cidr = String(opts.cidr || '10.99.0.1/24').trim();
  const pool = String(opts.pool || '10.99.0.10-10.99.0.250').trim();
  const dnsName = String(opts.dnsName || 'login.wifi').trim();
  const gw = cidr.split('/')[0];
  const net = _hsNet(cidr);
  return { iface, cidr, pool, dnsName, gw, net };
}

function _hsIsSafeName(n) { return /^[A-Za-z0-9_.-]{1,64}$/.test(String(n || '')); }
function _hsIsIp(h) { return _ipInt(h) !== null; }

function _hsVoucherProfiles() {
  try {
    return db.prepare('SELECT DISTINCT profile_name FROM voucher_packages WHERE is_active = 1 ORDER BY profile_name').all()
      .map(r => String(r.profile_name || '').trim()).filter(Boolean);
  } catch (_) { return []; }
}

function _hsBillingTarget() {
  const settings = getSettingsWithCache() || {};
  const raw = String(settings.app_url || settings.isolir_portal_url || '').trim();
  let url = null, hostname = '', billingIp = '';
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
    hostname = url.hostname;
    billingIp = _hsIsIp(hostname) ? hostname : '';
  } catch (_) {}
  return { raw, hostname, billingIp };
}

async function generateHotspotSetupScript(opts = {}) {
  const o = _hsOpts(opts);
  const bt = _hsBillingTarget();
  const profiles = _hsVoucherProfiles();
  const L = [];
  L.push('# ============================================================');
  L.push('# Script setup Hotspot untuk Billing (generate Billing)');
  L.push(`# Billing: ${bt.raw || '(app_url belum diisi di Pengaturan)'}  Host: ${bt.hostname || '-'}  IP: ${bt.billingIp || '-'}`);
  L.push(`# Interface klien: ${o.iface}  Gateway: ${o.gw}  Subnet: ${o.net || '-'}  Pool: ${o.pool}`);
  L.push('# Aman dijalankan ulang: entri bertanda BILLING_HS dihapus lalu dibuat lagi.');
  L.push('# Periksa interface, subnet, dan pool sebelum dijalankan (bisa bentrok dengan jaringan yang ada).');
  L.push('# JANGAN jalankan jika router SUDAH punya hotspot: pakai menu Setup Hotspot di billing (memakai yang sudah ada).');
  L.push('# ============================================================', '');

  L.push('# --- 1. IP, DHCP, dan pool untuk klien hotspot ---');
  if (o.net) L.push(`:do { /ip address add address=${o.cidr} interface=${o.iface} comment=${HS_MARK} } on-error={}`);
  else L.push('# PERINGATAN: cidr tidak valid, perbaiki parameter cidr');
  L.push(`:do { /ip pool add name=${HS_POOL} ranges=${o.pool} } on-error={}`);
  L.push(`:do { /ip dhcp-server add name=hs-billing-dhcp interface=${o.iface} address-pool=${HS_POOL} disabled=no lease-time=1h } on-error={}`);
  if (o.net) L.push(`:do { /ip dhcp-server network add address=${o.net} gateway=${o.gw} dns-server=${o.gw} comment=${HS_MARK} } on-error={}`, '');
  else L.push('');

  if (bt.hostname && !bt.billingIp) {
    L.push('# --- 2. DNS: klien bisa membuka halaman billing ---');
    L.push(`:do { /ip dns static add name=${bt.hostname} address=0.0.0.0 comment=${HS_MARK} } on-error={}`);
    L.push('');
  }

  L.push('# --- 3. Server & profil hotspot ---');
  L.push(`/ip hotspot remove [find name=${HS_SERVER}]`);
  L.push(`/ip hotspot profile remove [find name=${HS_PROFILE}]`);
  L.push(`/ip hotspot profile add name=${HS_PROFILE} hotspot-address=${o.gw} dns-name=${o.dnsName} login-by=http-pap,http-chap http-cookie-lifetime=1d`);
  L.push(`/ip hotspot add name=${HS_SERVER} interface=${o.iface} profile=${HS_PROFILE} address-pool=${HS_POOL} disabled=no`, '');

  L.push('# --- 4. Walled garden: halaman beli voucher & billing bisa dibuka sebelum login ---');
  L.push(`/ip hotspot walled-garden remove [find comment=${HS_MARK}]`);
  L.push(`/ip hotspot walled-garden ip remove [find comment=${HS_MARK}]`);
  if (bt.hostname && !bt.billingIp) L.push(`/ip hotspot walled-garden add dst-host=${bt.hostname} action=allow comment=${HS_MARK}`);
  if (bt.billingIp) L.push(`/ip hotspot walled-garden ip add dst-address=${bt.billingIp} action=accept comment=${HS_MARK}`);
  L.push('');

  L.push('# --- 5. NAT untuk klien hotspot ---');
  L.push(`/ip firewall nat remove [find comment=${HS_MARK}]`);
  if (o.net) L.push(`/ip firewall nat add chain=srcnat src-address=${o.net} action=masquerade comment=${HS_MARK}`);
  L.push('');

  L.push('# --- 6. Profil user voucher (nama harus sama dengan paket di billing) ---');
  if (!profiles.length) L.push('# (belum ada paket voucher aktif di billing)');
  for (const p of profiles) {
    if (!_hsIsSafeName(p)) { L.push(`# lewati profil "${p}": nama mengandung karakter tidak aman`); continue; }
    L.push(`:do { /ip hotspot user profile add name=${p} shared-users=1 comment=${HS_MARK} } on-error={}`);
  }
  L.push('', '# Selesai. Cek di billing: menu Setup Hotspot.');
  return L.join('\n') + '\n';
}

// Fungsi murni: menilai data router yang sudah dibaca. Dipisah agar bisa diuji tanpa router.
function evaluateHotspotSetup({ servers = [], profiles = [], uprofiles = [], wg = [], wgip = [], nat = [], addresses = [], pools = [], dhcpNetworks = [] }, opts = {}) {
  const o = _hsOpts(opts);
  const bt = opts.billing || { hostname: '', billingIp: '' };
  const checks = [];
  const add = (item, ok, detail) => checks.push({ item, ok: !!ok, detail: detail || '' });
  const yes = v => v === true || v === 'true' || v === 'yes';
  const cm = r => String(r.comment || '');

  const srv = servers.find(r => r.name === HS_SERVER);
  add(`Server hotspot "${HS_SERVER}" ada`, srv, srv ? `interface=${srv.interface || '-'}` : 'belum dibuat — jalankan skrip');
  if (srv) {
    add('Server tidak dinonaktifkan', !yes(srv.disabled));
    add(`Server memakai profil "${HS_PROFILE}"`, srv.profile === HS_PROFILE, `profil saat ini: ${srv.profile || '-'}`);
    add(`Interface server = ${o.iface}`, srv.interface === o.iface, `interface saat ini: ${srv.interface || '-'}`);
  }
  const prof = profiles.find(r => r.name === HS_PROFILE);
  add(`Profil hotspot "${HS_PROFILE}" ada`, prof);
  if (prof) add('DNS name login terisi', !!prof['dns-name'], prof['dns-name'] ? `dns-name=${prof['dns-name']}` : 'kosong');
  add(`Alamat gateway ${o.gw} ada di router`, addresses.some(a => String(a.address || '').split('/')[0] === o.gw));
  add(`Pool klien "${HS_POOL}" ada`, pools.some(p => p.name === HS_POOL));
  add('DHCP network untuk klien hotspot', dhcpNetworks.some(n => cm(n) === HS_MARK || (o.net && n.address === o.net)));

  const wgHost = bt.hostname && !bt.billingIp;
  const hasWgHost = wg.some(r => cm(r) === HS_MARK || (wgHost && r['dst-host'] === bt.hostname));
  if (wgHost || !bt.billingIp) add(`Walled garden host billing (${bt.hostname || 'app_url belum diisi'})`, hasWgHost);
  if (bt.billingIp) add(`Walled garden IP billing (${bt.billingIp})`, wgip.some(r => r['dst-address'] === bt.billingIp || cm(r) === HS_MARK));

  add('NAT masquerade untuk klien hotspot', nat.some(r => cm(r) === HS_MARK && r.action === 'masquerade') || (o.net && nat.some(r => r.action === 'masquerade' && r['src-address'] === o.net)));

  for (const p of _hsVoucherProfiles()) {
    add(`Profil voucher "${p}" ada di router`, uprofiles.some(u => u.name === p), uprofiles.some(u => u.name === p) ? '' : 'jalankan skrip ulang');
  }
  return { ok: checks.every(c => c.ok), checks };
}

async function checkHotspotSetup(routerId = null, opts = {}) {
  let conn = null;
  const errors = [];
  const rd = async (path) => {
    try { return await conn.client.menu(path).get(); }
    catch (e) { errors.push(`${path}: ${e.message}`); return []; }
  };
  try {
    conn = await getConnection(routerId);
    const [servers, profiles, uprofiles, wg, wgip, nat, addresses, pools, dhcpNetworks] = await Promise.all([
      rd('/ip/hotspot'), rd('/ip/hotspot/profile'), rd('/ip/hotspot/user/profile'),
      rd('/ip/hotspot/walled-garden'), rd('/ip/hotspot/walled-garden/ip'), rd('/ip/firewall/nat'),
      rd('/ip/address'), rd('/ip/pool'), rd('/ip/dhcp-server/network')
    ]);
    const result = evaluateHotspotSetup({ servers, profiles, uprofiles, wg, wgip, nat, addresses, pools, dhcpNetworks }, { ...opts, billing: _hsBillingTarget() });
    if (errors.length) result.checks.push({ item: 'Membaca data router', ok: false, detail: errors.join(' | ') });
    result.ok = result.checks.every(c => c.ok);
    return result;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}


// ─── Pindai router & pasang hotspot bertahap: pakai yang sudah ada, tambah yang belum ada, tidak pernah menimpa ───
const HS_PATHS = {
  pppProfiles: '/ppp/profile', pppSecrets: '/ppp/secret', pppAaa: '/ppp/aaa', radius: '/radius',
  addrlist: '/ip/firewall/address-list', filter: '/ip/firewall/filter',
  servers: '/ip/hotspot', profiles: '/ip/hotspot/profile', uprofiles: '/ip/hotspot/user/profile',
  pools: '/ip/pool', dhcp: '/ip/dhcp-server', dhcpNet: '/ip/dhcp-server/network', addresses: '/ip/address',
  wg: '/ip/hotspot/walled-garden', wgip: '/ip/hotspot/walled-garden/ip', nat: '/ip/firewall/nat'
};
const HS_INSTALL_PATH = {
  radius: '/radius', pppprofile: '/ppp/profile', addrlist: '/ip/firewall/address-list', addrlistMany: '/ip/firewall/address-list',
  filter: '/ip/firewall/filter', natdst: '/ip/firewall/nat',
  address: '/ip/address', pool: '/ip/pool', profile: '/ip/hotspot/profile', server: '/ip/hotspot',
  dhcp: '/ip/dhcp-server', dhcpnet: '/ip/dhcp-server/network', wg: '/ip/hotspot/walled-garden',
  wgip: '/ip/hotspot/walled-garden/ip', nat: '/ip/firewall/nat', uprofile: '/ip/hotspot/user/profile'
};

async function inventoryHotspot(routerId = null, opts = {}) {
  let conn = null;
  const errors = [];
  try {
    conn = opts.conn || await getConnection(routerId);
    const rd = async (path) => {
      try { return await conn.client.menu(path).get(); }
      catch (e) { errors.push(`${path}: ${e.message}`); return []; }
    };
    const inv = {};
    for (const [k, path] of Object.entries(HS_PATHS)) inv[k] = await rd(path);
    inv._errors = errors;
    return inv;
  } finally {
    if (conn && conn.api && !opts.conn) conn.api.close();
  }
}

// Fungsi murni: dari isi router + kebutuhan billing, hasilkan rencana per komponen.
// Komponen yang sudah ada -> 'adopt' (dipakai apa adanya). Yang belum -> 'install' (ditambahkan).
function planHotspotInstall(inv = {}, want = {}) {
  const items = [];
  const add = (it) => items.push(it);
  const iface = String(want.iface || want.interface || 'bridge').trim(); // terima kedua nama (form memakai 'interface')
  const packages = Array.isArray(want.packages) ? want.packages : [];
  const billingProfiles = Array.isArray(want.billingProfiles) ? want.billingProfiles : [];
  const bt = want.billing || { hostname: '', billingIp: '' };
  const cm = r => String(r.comment || '');

  // 1) Alamat di interface LAN klien
  const ifAddr = (inv.addresses || []).find(a => a.interface === iface);
  let cidr = String(want.cidr || '10.99.0.1/24').trim();
  if (ifAddr) {
    cidr = ifAddr.address;
    add({ key: 'address', action: 'adopt', status: 'ada', title: `Alamat ${cidr} di ${iface}`, detail: 'memakai alamat yang sudah ada di router' });
  } else {
    add({ key: 'address', kind: 'address', action: 'install', status: 'belum', title: `Pasang alamat ${cidr} di ${iface}`, data: { address: cidr, interface: iface, comment: HS_MARK } });
  }
  const gw = cidr.split('/')[0];
  const net = _hsNet(cidr);

  // 2) Server hotspot di interface itu (kalau sudah ada, pakai namanya, profilnya, dan pool-nya)
  const srv = (inv.servers || []).find(s => s.interface === iface);
  const serverName = srv ? srv.name : HS_SERVER;
  const profName = srv && srv.profile ? srv.profile : HS_PROFILE;

  // 3) Pool klien
  const poolName = srv && srv['address-pool'] ? srv['address-pool'] : HS_POOL;
  let pool = (inv.pools || []).find(p => p.name === poolName) || (inv.pools || []).find(p => p.ranges === want.pool);
  if (pool) add({ key: 'pool', action: 'adopt', status: 'ada', title: `Pool klien "${pool.name}"`, detail: `range ${pool.ranges}` });
  else add({ key: 'pool', kind: 'pool', action: 'install', status: 'belum', title: `Pasang pool klien "${HS_POOL}"`, data: { name: HS_POOL, ranges: want.pool || '10.99.0.10-10.99.0.250' } });
  const effPool = pool ? pool.name : HS_POOL;

  // 4) Profil hotspot
  const prof = (inv.profiles || []).find(p => p.name === profName);
  if (prof) add({ key: 'profile', action: 'adopt', status: 'ada', title: `Profil hotspot "${prof.name}"`, detail: `dns-name=${prof['dns-name'] || '-'}` });
  else add({ key: 'profile', kind: 'profile', action: 'install', status: 'belum', title: `Pasang profil hotspot "${profName}"`, data: { name: profName, 'hotspot-address': gw, 'dns-name': want.dnsName || 'login.wifi', 'login-by': 'http-pap,http-chap', 'http-cookie-lifetime': '1d' } });

  // 5) Server hotspot
  if (srv) add({ key: 'server', action: 'adopt', status: 'ada', title: `Server hotspot "${srv.name}"`, detail: `interface ${iface}, profil ${srv.profile || '-'}, pool ${srv['address-pool'] || '-'}` });
  else add({ key: 'server', kind: 'server', action: 'install', status: 'belum', title: `Pasang server hotspot "${serverName}" di ${iface}`, data: { name: serverName, interface: iface, profile: profName, 'address-pool': effPool, disabled: 'no' } });

  // 6) DHCP untuk klien
  const dhcp = (inv.dhcp || []).find(d => d.interface === iface);
  if (dhcp) add({ key: 'dhcp', action: 'adopt', status: 'ada', title: `DHCP server "${dhcp.name}"`, detail: `pool ${dhcp['address-pool'] || '-'}` });
  else add({ key: 'dhcp', kind: 'dhcp', action: 'install', status: 'belum', title: `Pasang DHCP server untuk ${iface}`, data: { name: 'hs-billing-dhcp', interface: iface, 'address-pool': effPool, disabled: 'no', 'lease-time': '1h' } });
  if (net) {
    const dnet = (inv.dhcpNet || []).find(n => n.address === net);
    if (dnet) add({ key: 'dhcpnet', action: 'adopt', status: 'ada', title: `Jaringan DHCP ${net}`, detail: `gateway ${dnet.gateway || '-'}` });
    else add({ key: 'dhcpnet', kind: 'dhcpnet', action: 'install', status: 'belum', title: `Pasang jaringan DHCP ${net}`, data: { address: net, gateway: gw, 'dns-server': gw, comment: HS_MARK } });
  }

  // 7) Walled garden: halaman billing bisa dibuka sebelum login
  if (bt.hostname && !bt.billingIp) {
    const wgh = (inv.wg || []).find(r => r['dst-host'] === bt.hostname);
    if (wgh) add({ key: 'wg', action: 'adopt', status: 'ada', title: `Walled garden host ${bt.hostname}` });
    else add({ key: 'wg', kind: 'wg', action: 'install', status: 'belum', title: `Walled garden host ${bt.hostname}`, data: { 'dst-host': bt.hostname, action: 'allow', comment: HS_MARK } });
  }
  if (bt.billingIp) {
    const wgi = (inv.wgip || []).find(r => r['dst-address'] === bt.billingIp);
    if (wgi) add({ key: 'wgip', action: 'adopt', status: 'ada', title: `Walled garden IP billing ${bt.billingIp}` });
    else add({ key: 'wgip', kind: 'wgip', action: 'install', status: 'belum', title: `Walled garden IP billing ${bt.billingIp}`, data: { 'dst-address': bt.billingIp, action: 'accept', comment: HS_MARK } });
  }

  // 8) NAT untuk subnet klien
  if (net) {
    const nat = (inv.nat || []).find(r => r.action === 'masquerade' && r['src-address'] === net);
    if (nat) add({ key: 'nat', action: 'adopt', status: 'ada', title: `NAT masquerade ${net}` });
    else add({ key: 'nat', kind: 'nat', action: 'install', status: 'belum', title: `Pasang NAT masquerade ${net}`, data: { chain: 'srcnat', 'src-address': net, action: 'masquerade', comment: HS_MARK } });
  }

  // 9) Profil user voucher: sesuai paket aktif di billing
  const uNames = new Set((inv.uprofiles || []).map(u => u.name));
  for (const name of packages) {
    if (uNames.has(name)) add({ key: 'uprofile:' + name, action: 'adopt', status: 'ada', title: `Profil voucher "${name}"` });
    else add({ key: 'uprofile:' + name, kind: 'uprofile', action: 'install', status: 'belum', title: `Pasang profil voucher "${name}"`, data: { name, 'shared-users': '1', comment: HS_MARK } });
  }

  // 10) Impor: profil di router yang belum ada di billing -> jadi paket (harga 0, nonaktif)
  for (const u of (inv.uprofiles || [])) {
    if (!u.name || billingProfiles.includes(u.name)) continue;
    add({ key: 'import:' + u.name, action: 'import', status: 'impor', title: `Impor profil router "${u.name}" sebagai paket billing`, detail: 'harga 0 dan nonaktif, atur harga di Paket & Voucher', data: { profile_name: u.name, validity: u['session-timeout'] || '' } });
  }

  const adopted = { iface, cidr, gw, net: net || '-', server: serverName, profile: profName, pool: effPool };
  const counts = { adopt: items.filter(i => i.action === 'adopt').length, install: items.filter(i => i.action === 'install').length, import: items.filter(i => i.action === 'import').length };
  return { items, adopted, counts, errors: inv._errors || [] };
}


// Planner gabungan: Hotspot, PPPoE, RADIUS, Web Isolir. Komponen yang ada -> adopt / info.
// Yang belum -> install (ditambah). Konflik urutan rule -> manual. Tidak pernah menghapus.
function planRouterSetup(inv = {}, want = {}) {
  const features = new Set(Array.isArray(want.features) ? want.features : ['hotspot', 'pppoe', 'radius', 'isolir']);
  const bt = want.billing || { hostname: '', billingIp: '' };
  const ip = bt.billingIp || '';
  const items = [];
  const add = (feature, it) => items.push({ ...it, feature, key: feature + '/' + it.key });
  const addrl = inv.addrlist || [];
  const filt = inv.filter || [];
  let hsPlan = null;

  if (features.has('hotspot')) {
    hsPlan = planHotspotInstall(inv, want);
    for (const it of hsPlan.items) add('hotspot', it);
  }

  if (features.has('pppoe')) {
    const poolRanges = want.isolirPool || '10.10.99.2-10.10.99.254';
    const pool = (inv.pools || []).find(p => p.name === 'isolir-pool') || (inv.pools || []).find(p => p.ranges === poolRanges);
    if (pool) add('pppoe', { key: 'pool', action: 'adopt', status: 'ada', title: `Pool isolir "${pool.name}"`, detail: `range ${pool.ranges}` });
    else add('pppoe', { key: 'pool', kind: 'pool', action: 'install', status: 'belum', title: 'Pasang pool isolir "isolir-pool"', data: { name: 'isolir-pool', ranges: poolRanges } });
    const prof = (inv.pppProfiles || []).find(p => p.name === 'isolir');
    if (prof) add('pppoe', { key: 'profile', action: 'adopt', status: 'ada', title: 'Profil PPP "isolir"', detail: `remote-address=${prof['remote-address'] || '-'}` });
    else add('pppoe', { key: 'profile', kind: 'pppprofile', action: 'install', status: 'belum', title: 'Pasang profil PPP "isolir"', data: { name: 'isolir', 'remote-address': 'isolir-pool', comment: 'BILLING_ISOLIR' } });
    add('pppoe', { key: 'secrets', action: 'info', status: 'info', title: `Akun PPP di router: ${(inv.pppSecrets || []).length}`, detail: 'akun tidak diubah oleh pemasangan ini' });
  }

  if (features.has('radius')) {
    if (!ip) {
      add('radius', { key: 'radius', action: 'manual', status: 'manual', title: 'RADIUS: isi app_url dengan IP billing', detail: 'RADIUS butuh alamat IP billing' });
    } else {
      const rad = (inv.radius || []).find(r => r.address === ip);
      if (rad) add('radius', { key: 'radius', action: 'adopt', status: 'ada', title: `RADIUS ke ${ip}`, detail: `service ${rad.service || '-'}` });
      else add('radius', { key: 'radius', kind: 'radius', action: 'install', status: 'belum', title: `Pasang RADIUS ke billing ${ip}`, detail: 'secret sama dengan Pengaturan billing (radius_secret)', data: { address: ip, secret: want.radiusSecret || 'secret123', service: 'ppp,hotspot', 'authentication-port': '1812', 'accounting-port': '1813', timeout: '1500ms', comment: 'BILLING_RADIUS' } });
    }
    const aaa = (inv.pppAaa || [])[0] || {};
    const aaaOn = String(aaa['use-radius']) === 'true' || String(aaa['use-radius']) === 'yes';
    if (aaaOn) add('radius', { key: 'aaa', action: 'adopt', status: 'ada', title: 'PPP AAA memakai RADIUS' });
    else add('radius', { key: 'aaa', action: 'manual', status: 'manual', title: 'Aktifkan PPP AAA pakai RADIUS', detail: 'Winbox: PPP → AAA → centang Use RADIUS dan Accounting' });
  }

  if (features.has('isolir')) {
    if (!ip) {
      add('isolir', { key: 'ip', action: 'manual', status: 'manual', title: 'Web isolir: isi app_url dengan IP billing (bukan domain)', detail: 'NAT dan address-list butuh IP' });
    } else {
      const poolRanges = want.isolirPool || '10.10.99.2-10.10.99.254';
      const hasBilling = addrl.some(a => a.list === 'BILLING' && a.address === ip);
      if (hasBilling) add('isolir', { key: 'list-billing', action: 'adopt', status: 'ada', title: `Address-list BILLING ${ip}` });
      else add('isolir', { key: 'list-billing', kind: 'addrlist', action: 'install', status: 'belum', title: `Pasang address-list BILLING ${ip}`, data: { list: 'BILLING', address: ip, comment: 'BILLING_ISOLIR' } });
      const hasPool = addrl.some(a => a.list === 'LIST_ISOLIR');
      if (hasPool) add('isolir', { key: 'list-isolir', action: 'adopt', status: 'ada', title: 'Address-list LIST_ISOLIR (sudah ada isinya)' });
      else add('isolir', { key: 'list-isolir', kind: 'addrlist', action: 'install', status: 'belum', title: 'Pasang pool address-list LIST_ISOLIR', detail: 'diisi otomatis saat pelanggan diisolir (on-up profil PPP)', data: { list: 'LIST_ISOLIR', address: poolRanges, comment: 'BILLING_ISOLIR_POOL' } });
      const waHas = addrl.some(a => a.list === 'WHATSAPP');
      const WA = ['57.144.0.0/14','157.240.0.0/16','31.13.24.0/21','31.13.64.0/18','129.134.0.0/16','173.252.64.0/18','179.60.192.0/22','185.60.216.0/22'];
      if (waHas) add('isolir', { key: 'list-wa', action: 'adopt', status: 'ada', title: 'Address-list WhatsApp (OTP tetap jalan)' });
      else add('isolir', { key: 'list-wa', kind: 'addrlistMany', action: 'install', status: 'belum', title: 'Pasang address-list WhatsApp (OTP tetap jalan saat isolir)', detail: `${WA.length} rentang alamat Meta`, data: WA.map(a => ({ list: 'WHATSAPP', address: a, comment: 'Meta/WhatsApp' })) });

      const dropExists = filt.some(r => r.comment === 'BILLING_ISOLIR_BLOCK_REST');
      const dnsUdp = filt.some(r => r.comment === 'BILLING_ISOLIR_DNS');
      const dnsTcp = filt.some(r => r.comment === 'BILLING_ISOLIR_DNS_TCP');
      const allowB = filt.some(r => r.comment === 'BILLING_ISOLIR_ALLOW');
      const allowW = filt.some(r => r.comment === 'BILLING_ISOLIR_WHATSAPP');
      // Aturan izin harus berada di atas aturan drop. API menambah di bawah, jadi kalau drop sudah ada, izin baru jadi manual.
      const permitConflict = dropExists;
      const permit = (key, title, comment, extra, present) => {
        if (present) add('isolir', { key, action: 'adopt', status: 'ada', title });
        else if (permitConflict) add('isolir', { key, action: 'manual', status: 'konflik', title, detail: 'aturan drop sudah ada; pindahkan rule ini ke atas drop di Winbox' });
        else add('isolir', { key, kind: 'filter', action: 'install', status: 'belum', title, data: { chain: 'forward', action: 'accept', comment, ...extra } });
      };
      permit('dns-udp', 'Izin DNS UDP untuk isolir', 'BILLING_ISOLIR_DNS', { 'src-address-list': 'LIST_ISOLIR', protocol: 'udp', 'dst-port': '53' }, dnsUdp);
      permit('dns-tcp', 'Izin DNS TCP untuk isolir', 'BILLING_ISOLIR_DNS_TCP', { 'src-address-list': 'LIST_ISOLIR', protocol: 'tcp', 'dst-port': '53' }, dnsTcp);
      permit('allow-billing', 'Izin akses ke billing', 'BILLING_ISOLIR_ALLOW', { 'src-address-list': 'LIST_ISOLIR', 'dst-address-list': 'BILLING' }, allowB);
      permit('allow-wa', 'Izin WhatsApp untuk isolir', 'BILLING_ISOLIR_WHATSAPP', { 'src-address-list': 'LIST_ISOLIR', 'dst-address-list': 'WHATSAPP' }, allowW);

      const natHas = (inv.nat || []).some(r => r.comment === 'BILLING_ISOLIR_HTTP' || (r.action === 'dst-nat' && r['to-ports'] === '8099' && r['src-address-list'] === 'LIST_ISOLIR'));
      if (natHas) add('isolir', { key: 'nat-http', action: 'adopt', status: 'ada', title: 'Redirect HTTP isolir (NAT dst-nat ke 8099)' });
      else add('isolir', { key: 'nat-http', kind: 'natdst', action: 'install', status: 'belum', title: 'Pasang redirect HTTP isolir ke halaman billing', data: { chain: 'dstnat', protocol: 'tcp', 'dst-port': '80', 'src-address-list': 'LIST_ISOLIR', 'dst-address-list': '!BILLING', action: 'dst-nat', 'to-addresses': ip, 'to-ports': '8099', comment: 'BILLING_ISOLIR_HTTP' } });

      if (dropExists) add('isolir', { key: 'drop', action: 'adopt', status: 'ada', title: 'Blokir sisa trafik isolir (drop)', detail: 'pastikan rule ini paling bawah di chain forward' });
      else if (permitConflict) add('isolir', { key: 'drop', action: 'manual', status: 'konflik', title: 'Blokir sisa trafik isolir', detail: 'tidak dipasang otomatis; sudah ada izin di bawah drop' });
      else add('isolir', { key: 'drop', kind: 'filter', action: 'install', status: 'belum', title: 'Pasang blokir sisa trafik isolir (paling bawah)', detail: 'tanpa ini pelanggan isolir hanya dialihkan HTTP', data: { chain: 'forward', 'src-address-list': 'LIST_ISOLIR', action: 'drop', comment: 'BILLING_ISOLIR_BLOCK_REST' } });
    }
  }

  const counts = { adopt: items.filter(i => i.action === 'adopt').length, install: items.filter(i => i.action === 'install').length, manual: items.filter(i => i.action === 'manual').length, info: items.filter(i => i.action === 'info').length };
  return {
    items, counts,
    adopted: hsPlan ? hsPlan.adopted : null,
    features: [...features],
    errors: inv._errors || []
  };
}

// Pasang hanya item yang dipilih dan belum ada. Tidak pernah menghapus atau mengubah yang sudah ada.
async function applyHotspotInstall(routerId, items = [], opts = {}) {
  const results = [];
  let conn = null;
  try {
    const todo = items.filter(i => i.action === 'install' || i.action === 'import');
    const needsRouter = todo.some(i => i.action === 'install');
    if (needsRouter) conn = opts.conn || await getConnection(routerId);
    for (const it of todo) {
      try {
        if (it.action === 'import') {
          // UNIQUE(router_id, profile_name) tidak mencegah duplikat kalau router_id NULL (router default),
          // jadi cek dulu secara eksplisit.
          const rid = routerId ?? null;
          const exists = db.prepare('SELECT id FROM voucher_packages WHERE COALESCE(router_id, -1) = COALESCE(?, -1) AND profile_name = ?')
            .get(rid, String(it.data.profile_name));
          if (exists) { results.push({ key: it.key, ok: true, detail: 'sudah ada di paket billing, dilewati' }); continue; }
          db.prepare('INSERT INTO voucher_packages (router_id, profile_name, price, validity, is_active) VALUES (?, ?, 0, ?, 0)')
            .run(rid, String(it.data.profile_name), String(it.data.validity || ''));
          results.push({ key: it.key, ok: true, detail: 'diimpor ke paket billing (nonaktif, harga 0)' });
          continue;
        }
        const path = HS_INSTALL_PATH[it.kind];
        if (!path) throw new Error('jenis komponen tidak dikenal: ' + it.kind);
        if (it.kind === 'addrlistMany') {
          for (const row of it.data) await conn.client.menu(path).add(row);
          results.push({ key: it.key, ok: true, detail: `${it.data.length} entri dipasang` });
          continue;
        }
        await conn.client.menu(path).add(it.data);
        results.push({ key: it.key, ok: true, detail: 'dipasang' });
      } catch (e) {
        results.push({ key: it.key, ok: false, detail: e.message || String(e) });
      }
    }
  } finally {
    if (conn && conn.api && !opts.conn) conn.api.close();
  }
  return results;
}

module.exports = {
  addPppoeUser,
  updatePppoeUser,
  deletePppoeUser,
  upsertPppoeSecret,
  getApiConnection,
  checkConnection,
  getConnection,
  getPppoeProfiles,
  getPppoeUsers,
  setPppoeProfile,
  getPppoeSecrets,
  getPppoeSecretsFull,
  addPppoeSecret,
  createPppoeSecret,
  updatePppoeSecret,
  deletePppoeSecret,
  getHotspotUsers,
  addHotspotUser,
  updateHotspotUser,
  deleteHotspotUser,
  getHotspotUserByName,
  setHotspotUserDisabled,
  upsertHotspotUser,
  getHotspotProfiles,
  getPppoeActive,
  getActivePppoeSessionsMap,
  getActivePppoeUsers,
  isolateCustomerPppoe,
  unisolateCustomerPppoe,
  getAllActiveSessionsMap,
  getHotspotActive,
  getIpPools,
  getQueueTypes,
  getQueueParents,
  addIpPool,
  updateIpPool,
  deleteIpPool,
  addPppoeProfile,
  updatePppoeProfile,
  deletePppoeProfile,
  getHotspotUserProfiles,
  getHotspotUserProfileById,
  addHotspotUserProfile,
  updateHotspotUserProfile,
  deleteHotspotUserProfile,
  getBackup,
  kickPppoeUser,
  kickHotspotUser,
  getSystemIdentity,
  getSystemResource,
  getSystemScripts,
  getAllRouters,
  getRouterById,
  createRouter,
  updateRouter,
  deleteRouter,
  setupIsolirFirewall,
  setupPppoeNetwork,
  buildPoolRanges,
  ensurePppProfileIsolirAddressListHook,
  getIsolirPoolAddressRange,
  ensureIsolirPoolAddressList,
  generateIsolirPortalScript,
  generateIsolirCloudScript,
  generateHotspotSetupScript,
  checkHotspotSetup,
  evaluateHotspotSetup,
  inventoryHotspot,
  planHotspotInstall,
  planRouterSetup,
  getIsolirPoolAddressRange,
  getHotspotBillingTarget: _hsBillingTarget,
  applyHotspotInstall,
  manageStaticIp,
  removeStaticIp
};
