const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const db = require('./database');
const { isStaleRunningLock } = require('./running-lock');

// Graceful Electron helpers — fall back to plain Node.js when running as API server
function getAppPath() {
  try { return require('electron').app.getAppPath(); } catch { return path.join(__dirname, '../..'); }
}
function getAppVersion() {
  try { return require('electron').getAppVersion(); } catch {
    try { return require('../../package.json').version; } catch { return '0.0.0'; }
  }
}
function getSafeStorage() {
  try { return require('electron').safeStorage; } catch { return null; }
}

const ENCRYPTED_PREFIX = 'enc:v1:';
const PLAIN_PREFIX = 'plain:v1:';
const ANTY_SOURCE = 'anty-browser';
const DEFAULT_REFRESH_SEGMENT = 'refresh';
const DEFAULT_PUSH_SEGMENT = 'profiles/push';
const DEFAULT_PULL_SEGMENT = 'profiles/pull';
const CURSOR_SETTING_KEY = 'profiles_sync_cursor';
const CLOUD_BOOTSTRAP_SETTING_KEY = 'profiles_cloud_bootstrapped';
const USE_KEYCHAIN = String(process.env.ANTY_USE_KEYCHAIN || '').trim().toLowerCase() === 'true';

// Серверний інстанс (Linux runtime для Outbound): хмара — джерело правди.
// Профіль перед стартом береться з хмари, після стопу назад іде лише сесія
// (cookies, storage_state, last_launched_at). Локальні копії в хмару не пушаться
// ніколи: ні черга, ні повний синк — інакше застарілі серверні відбитки й проксі
// перезаписали б профілі команди.
const CLOUD_SOURCE = String(process.env.ANTY_CLOUD_SOURCE || '').trim() === '1';

let staticPlatformConfigCache = null;
let syncInProgress = false;
let syncScheduled = null;
let lastSyncResult = { ok: true, skipped: true, reason: 'not_started' };

function loadStaticPlatformConfig() {
  if (staticPlatformConfigCache) return staticPlatformConfigCache;

  const candidatePaths = [
    path.join(getAppPath(), 'config', 'platform.json'),
    path.join(process.cwd(), 'config', 'platform.json')
  ];

  for (const filePath of candidatePaths) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      staticPlatformConfigCache = {
        authUrl: String(parsed?.authUrl || '').trim(),
        refreshUrl: String(parsed?.refreshUrl || '').trim(),
        deviceTokenUrl: String(parsed?.deviceTokenUrl || '').trim(),
        profilesPushUrl: String(parsed?.profilesPushUrl || '').trim(),
        profilesPullUrl: String(parsed?.profilesPullUrl || '').trim(),
        cloudProfilesRequired: parseBoolean(parsed?.cloudProfilesRequired, true)
      };
      return staticPlatformConfigCache;
    } catch (_) {
      // Ignore invalid config and continue fallback chain.
    }
  }

  staticPlatformConfigCache = {
    authUrl: '',
    refreshUrl: '',
    deviceTokenUrl: '',
    profilesPushUrl: '',
    profilesPullUrl: '',
    cloudProfilesRequired: true
  };
  return staticPlatformConfigCache;
}

function deriveSiblingUrl(baseUrl, targetSegment) {
  if (!baseUrl) return '';
  try {
    const normalized = new URL(baseUrl);
    const segments = normalized.pathname.split('/').filter(Boolean);
    const loginIndex = segments.lastIndexOf('login');
    if (loginIndex >= 0) {
      segments[loginIndex] = targetSegment;
      normalized.pathname = `/${segments.join('/')}`;
      return normalized.toString();
    }
  } catch (_) {
    return '';
  }
  return '';
}

function getAuthUrl() {
  const staticConfig = loadStaticPlatformConfig();
  return (
    db.getSetting('platform_auth_url')
    || process.env.ANTY_PLATFORM_AUTH_URL
    || staticConfig.authUrl
    || ''
  ).trim();
}

function getRefreshUrl() {
  const staticConfig = loadStaticPlatformConfig();
  const configured = (
    db.getSetting('platform_refresh_url')
    || process.env.ANTY_PLATFORM_REFRESH_URL
    || staticConfig.refreshUrl
    || ''
  ).trim();
  if (configured) return configured;
  return deriveSiblingUrl(getAuthUrl(), DEFAULT_REFRESH_SEGMENT);
}

function getDeviceTokenUrl() {
  const staticConfig = loadStaticPlatformConfig();
  return (
    db.getSetting('platform_device_token_url')
    || process.env.ANTY_PLATFORM_DEVICE_TOKEN_URL
    || staticConfig.deviceTokenUrl
    || ''
  ).trim();
}

function getProfilesPushUrl() {
  const staticConfig = loadStaticPlatformConfig();
  const configured = (
    process.env.ANTY_PLATFORM_PROFILES_PUSH_URL
    || staticConfig.profilesPushUrl
    || db.getSetting('platform_profiles_push_url')
    || ''
  ).trim();
  if (configured) return configured;
  return deriveSiblingUrl(getAuthUrl(), DEFAULT_PUSH_SEGMENT);
}

function getProfilesPullUrl() {
  const staticConfig = loadStaticPlatformConfig();
  const configured = (
    process.env.ANTY_PLATFORM_PROFILES_PULL_URL
    || staticConfig.profilesPullUrl
    || db.getSetting('platform_profiles_pull_url')
    || ''
  ).trim();
  if (configured) return configured;
  return deriveSiblingUrl(getAuthUrl(), DEFAULT_PULL_SEGMENT);
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function isCloudProfilesRequired() {
  const staticConfig = loadStaticPlatformConfig();
  const raw = (
    db.getSetting('platform_profiles_cloud_required')
    || process.env.ANTY_CLOUD_PROFILES_REQUIRED
    || process.env.ANTY_PLATFORM_CLOUD_PROFILES_REQUIRED
    || staticConfig.cloudProfilesRequired
  );
  return parseBoolean(raw, true);
}

function decryptSecret(value) {
  if (!value) return '';
  if (String(value).startsWith(PLAIN_PREFIX)) {
    try {
      return Buffer.from(String(value).slice(PLAIN_PREFIX.length), 'base64').toString('utf8');
    } catch (_) {
      return '';
    }
  }
  try {
    if (String(value).startsWith(ENCRYPTED_PREFIX)) {
      if (!USE_KEYCHAIN) return '';
      const encoded = String(value).slice(ENCRYPTED_PREFIX.length);
      const buffer = Buffer.from(encoded, 'base64');
      const ss = getSafeStorage();
      if (ss && ss.isEncryptionAvailable()) {
        return ss.decryptString(buffer);
      }
      return buffer.toString('utf8');
    }
  } catch (_) {
    return '';
  }
  return '';
}

function getStateRow() {
  return db.getDb().prepare('SELECT * FROM account_state WHERE id = 1').get();
}

function getAccessToken() {
  const row = getStateRow() || {};
  return decryptSecret(row.access_token || '');
}

function getRefreshToken() {
  const row = getStateRow() || {};
  return decryptSecret(row.refresh_token || '');
}

function markSessionInvalid() {
  try {
    db.getDb().prepare(`
      UPDATE account_state
      SET
        is_logged_in = 0,
        updated_at = datetime('now')
      WHERE id = 1
    `).run();
  } catch (_) {
    // Keep sync flow robust even if DB write fails.
  }
}

function encryptSecret(secret) {
  if (!secret) return '';
  if (USE_KEYCHAIN) {
    try {
      const ss = getSafeStorage();
      if (ss && ss.isEncryptionAvailable()) {
        return `${ENCRYPTED_PREFIX}${ss.encryptString(secret).toString('base64')}`;
      }
    } catch (_) {}
  }
  return `${PLAIN_PREFIX}${Buffer.from(secret, 'utf8').toString('base64')}`;
}

function saveSessionTokens({ accessToken, refreshToken, expiresAt }) {
  const encryptedAccess = encryptSecret(accessToken || '');
  const encryptedRefresh = encryptSecret(refreshToken || '');
  db.getDb().prepare(`
    UPDATE account_state
    SET
      access_token = ?,
      refresh_token = ?,
      token_expires_at = ?,
      updated_at = datetime('now')
    WHERE id = 1
  `).run(encryptedAccess, encryptedRefresh, String(expiresAt || ''));
}

function normalizeLoginPayload(payload) {
  const root = payload && typeof payload === 'object' ? payload : {};
  const nested = root.data && typeof root.data === 'object' ? root.data : {};
  return {
    accessToken: String(root.access_token || root.accessToken || root.token || nested.access_token || nested.accessToken || nested.token || ''),
    refreshToken: String(root.refresh_token || root.refreshToken || nested.refresh_token || nested.refreshToken || ''),
    tokenExpiresAt: String(root.expires_at || root.expiresAt || nested.expires_at || nested.expiresAt || '')
  };
}

async function refreshAccessToken() {
  const refreshUrl = getRefreshUrl();
  const refreshToken = getRefreshToken();
  if (!refreshUrl) {
    return { ok: false, reason: 'refresh_url_not_configured' };
  }
  if (!refreshToken) {
    markSessionInvalid();
    return { ok: false, reason: 'missing_refresh_token' };
  }

  try {
    const response = await fetch(refreshUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        refresh_token: refreshToken,
        source: ANTY_SOURCE,
        appVersion: getAppVersion(),
        device: getDeviceInfo()
      })
    });
    const body = parseJsonSafe(await response.text());
    if (!response.ok) {
      if (response.status === 401 || response.status === 403 || response.status === 423) {
        markSessionInvalid();
      }
      return { ok: false, status: response.status, reason: body?.error || `refresh_failed_${response.status}` };
    }

    const normalized = normalizeLoginPayload(body);
    if (!normalized.accessToken) {
      markSessionInvalid();
      return { ok: false, reason: 'missing_access_token_after_refresh' };
    }

    saveSessionTokens({
      accessToken: normalized.accessToken,
      refreshToken: normalized.refreshToken || refreshToken,
      expiresAt: normalized.tokenExpiresAt
    });
    return { ok: true, accessToken: normalized.accessToken };
  } catch (err) {
    return { ok: false, reason: err.message || 'refresh_exception' };
  }
}

// Fallback: obtain a fresh session using the device ID when refresh_token is expired.
// Calls the /auth/device-token endpoint which uses the registered device session.
async function refreshAccessTokenViaDevice() {
  const deviceTokenUrl = getDeviceTokenUrl();
  if (!deviceTokenUrl) {
    return { ok: false, reason: 'device_token_url_not_configured' };
  }
  try {
    const response = await fetch(deviceTokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: ANTY_SOURCE,
        appVersion: getAppVersion(),
        device: getDeviceInfo()
      })
    });
    const body = parseJsonSafe(await response.text());
    if (!response.ok) {
      return { ok: false, status: response.status, reason: body?.error || `device_token_failed_${response.status}` };
    }
    const accessToken = body?.access_token || '';
    const refreshToken = body?.refresh_token || '';
    const expiresAt = body?.expires_at || '';
    if (!accessToken) {
      return { ok: false, reason: 'missing_access_token_in_device_response' };
    }
    saveSessionTokens({ accessToken, refreshToken, expiresAt });
    // Mark session as valid again
    try {
      db.getDb().prepare(
        "UPDATE account_state SET is_logged_in = 1, updated_at = datetime('now') WHERE id = 1"
      ).run();
    } catch (_) {}
    return { ok: true, accessToken };
  } catch (err) {
    return { ok: false, reason: err.message || 'device_token_exception' };
  }
}

function isLoggedIn() {
  const row = getStateRow() || {};
  // If we have tokens, let fetchWithAuthRetry attempt the sync and handle 401/refresh.
  // Only skip if there are truly no tokens (explicit logout clears them).
  const hasToken = Boolean(getAccessToken() || getRefreshToken());
  if (!hasToken) return false;
  // Respect explicit is_logged_in = 1 as a fast path, but also allow syncing when
  // is_logged_in = 0 yet tokens exist (e.g. server context after token expiry — the
  // refresh flow inside fetchWithAuthRetry will fix the session or mark it invalid).
  return true;
}

function getOrCreateStableDeviceId() {
  const existing = String(db.getSetting('anty_device_id') || '').trim();
  if (existing) return existing;
  const generated = (crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex')).replace(/-/g, '');
  db.setSetting('anty_device_id', generated);
  return generated;
}

function getDeviceInfo() {
  return {
    deviceId: getOrCreateStableDeviceId(),
    deviceName: os.hostname(),
    os: `${os.platform()}-${os.release()}`,
    arch: os.arch()
  };
}

function parseJsonSafe(text) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (_) {
    return {};
  }
}

function normalizeTagNames(input) {
  if (!input) return [];
  const source = Array.isArray(input) ? input : String(input).split(',');
  return Array.from(new Set(source
    .map((entry) => {
      if (entry && typeof entry === 'object') return String(entry.name || '').trim();
      return String(entry || '').trim();
    })
    .filter(Boolean)
    .map((name) => name.slice(0, 64))));
}

function normalizeProfileForPayload(profile) {
  if (!profile) return null;
  return {
    localId: profile.id,
    remoteId: profile.remote_id || '',
    teamId: profile.team_id || '',
    name: profile.name || '',
    status: profile.status || 'ready',
    userAgent: profile.user_agent || '',
    fingerprint: parseJsonSafe(profile.fingerprint || '{}'),
    cookies: parseJsonSafe(profile.cookies || '[]'),
    storageState: parseJsonSafe(profile.storage_state || '{}'),
    lastOpenTabs: parseJsonSafe(profile.last_open_tabs || '[]'),
    warmupCompleted: profile.warmup_completed ? 1 : 0,
    notes: profile.notes || '',
    tags: normalizeTagNames(profile.tags),
    startPage: profile.start_page || 'https://whoer.net',
    warmupUrl: profile.warmup_url || '',
    createdAt: profile.created_at || '',
    modifiedAt: profile.modified_at || '',
    lastLaunchedAt: profile.last_launched_at || '',
    cloudUpdatedAt: profile.cloud_updated_at || '',
    // Pass creator name so server preserves it (e.g. when created via API with custom created_by)
    createdByName: profile.created_by || '',
    runningOn: profile.running_on || '',
    // Proxy is included so it syncs across devices; proxy_id itself stays local
    proxy: profile.proxy_host
      ? {
          type: profile.proxy_type || 'http',
          host: profile.proxy_host || '',
          port: Number(profile.proxy_port) || 0,
          username: profile.proxy_username || '',
          password: profile.proxy_password || '',
        }
      : null,
  };
}

function normalizeCloudProfile(item) {
  const root = item && typeof item === 'object' ? item : {};
  const lastLaunchedAt = String(
    root.lastLaunchedAt ||
    root.last_launched_at ||
    root.data?.lastLaunchedAt ||
    root.data?.last_launched_at ||
    ''
  ).trim();

  // Parse proxy object sent from cloud (may be null if profile has no proxy)
  const rawProxy = root.proxy && typeof root.proxy === 'object' ? root.proxy : null;
  const proxy = (rawProxy && rawProxy.host)
    ? {
        type: String(rawProxy.type || 'http'),
        host: String(rawProxy.host || ''),
        port: Number(rawProxy.port) || 0,
        username: String(rawProxy.username || ''),
        password: String(rawProxy.password || ''),
      }
    : null;

  return {
    remoteId: String(root.remoteId || root.id || '').trim(),
    teamId: String(root.teamId || '').trim(),
    cloudUpdatedAt: String(root.updatedAt || root.cloudUpdatedAt || '').trim(),
    data: {
      name: String(root.name || 'New Profile'),
      status: String(root.status || 'ready'),
      user_agent: String(root.userAgent || root.user_agent || ''),
      fingerprint: root.fingerprint && typeof root.fingerprint === 'object' ? root.fingerprint : {},
      cookies: Array.isArray(root.cookies) ? root.cookies : [],
      storage_state: root.storageState && typeof root.storageState === 'object'
        ? root.storageState
        : (root.storage_state && typeof root.storage_state === 'object' ? root.storage_state : {}),
      notes: String(root.notes || ''),
      last_open_tabs: Array.isArray(root.lastOpenTabs)
        ? root.lastOpenTabs
        : (Array.isArray(root.last_open_tabs) ? root.last_open_tabs : undefined),
      warmup_completed: (root.warmupCompleted !== undefined || root.warmup_completed !== undefined)
        ? (Number(root.warmupCompleted ?? root.warmup_completed) ? 1 : 0)
        : undefined,
      tags: normalizeTagNames(root.tags || root.data?.tags || []),
      start_page: String(root.startPage || root.start_page || 'https://whoer.net'),
      warmup_url: String(root.warmupUrl || root.warmup_url || '').trim(),
      last_launched_at: lastLaunchedAt || undefined,
      remote_id: String(root.remoteId || root.id || '').trim(),
      team_id: String(root.teamId || '').trim(),
      cloud_updated_at: String(root.updatedAt || root.cloudUpdatedAt || '').trim(),
      running_on: String(root.runningOn || root.running_on || '').trim(),
      // Map cloud created_by_name → local created_by
      // Note: pull response returns createdBy as object {id, email, name} — extract .name
      created_by: String(
        root.created_by_name ||
        root.createdByName   ||
        (root.createdBy && typeof root.createdBy === 'object' ? root.createdBy.name : root.createdBy) ||
        root.created_by      || ''
      ).trim(),
      // Proxy object is resolved to a local proxy_id in pullProfilesFromCloud
      _proxy: proxy,
    },
    deleted: Boolean(root.deleted || root.isDeleted)
  };
}

function extractProfilesList(body) {
  if (Array.isArray(body?.profiles)) return body.profiles;
  if (Array.isArray(body?.items)) return body.items;
  if (Array.isArray(body?.data?.profiles)) return body.data.profiles;
  if (Array.isArray(body?.data?.items)) return body.data.items;
  return [];
}

function extractCursor(body) {
  return String(body?.cursor || body?.data?.cursor || '').trim();
}

function extractRemoteId(body) {
  return String(
    body?.remoteId
      || body?.profile?.remoteId
      || body?.profile?.id
      || body?.data?.remoteId
      || body?.data?.id
      || ''
  ).trim();
}

function extractTeamId(body) {
  return String(body?.teamId || body?.data?.teamId || '').trim();
}

function extractCloudUpdatedAt(body) {
  return String(body?.updatedAt || body?.data?.updatedAt || '').trim();
}

function setSyncCursor(cursor) {
  if (!cursor) return;
  db.setSetting(CURSOR_SETTING_KEY, cursor);
}

function getSyncCursor() {
  return String(db.getSetting(CURSOR_SETTING_KEY) || '').trim();
}

function onLocalProfileUpsert(profile) {
  if (CLOUD_SOURCE) return null;
  const normalized = normalizeProfileForPayload(profile);
  if (!normalized) return null;
  return db.enqueueProfileSync('profile_upsert', { profile: normalized });
}

function onLocalProfileDelete(profile) {
  if (CLOUD_SOURCE) return null;
  const normalized = normalizeProfileForPayload(profile);
  if (!normalized) return null;
  // Drop this profile's pending upserts first: pushed after the delete they would
  // re-create it in the cloud, and the next pull would hand it back.
  try {
    const dropped = db.dropQueuedUpsertsForProfile(profile.id, profile.remote_id);
    if (dropped > 0) console.log(`[Sync] Dropped ${dropped} queued upsert(s) for deleted profile ${profile.id}`);
  } catch (err) {
    console.error('[Sync] Could not clear queued upserts before delete:', err.message);
  }
  return db.enqueueProfileSync('profile_delete', {
    localId: profile.id,
    remoteId: profile.remote_id || '',
    teamId: profile.team_id || '',
    modifiedAt: profile.modified_at || new Date().toISOString(),
    profile: normalized
  });
}

function markCloudBootstrapped(value) {
  db.setSetting(CLOUD_BOOTSTRAP_SETTING_KEY, value ? '1' : '0');
}

function isCloudBootstrapped() {
  return String(db.getSetting(CLOUD_BOOTSTRAP_SETTING_KEY) || '') === '1';
}

async function fetchWithAuthRetry(url, payload) {
  let token = getAccessToken();
  if (!token) {
    let refreshedWithoutToken = await refreshAccessToken();
    // Fallback to device-based token if refresh_token is also invalid
    if (!refreshedWithoutToken.ok) {
      refreshedWithoutToken = await refreshAccessTokenViaDevice();
    }
    if (!refreshedWithoutToken.ok) {
      return {
        ok: false,
        status: Number(refreshedWithoutToken.status || 401),
        body: {},
        reason: refreshedWithoutToken.reason || 'missing_access_token'
      };
    }
    token = refreshedWithoutToken.accessToken || getAccessToken();
    if (!token) {
      markSessionInvalid();
      return { ok: false, status: 401, body: {}, reason: 'missing_access_token_after_refresh' };
    }
  }

  const send = async (accessToken) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    const body = parseJsonSafe(await response.text());
    return { ok: response.ok, status: response.status, body };
  };

  try {
    let result = await send(token);
    if (result.ok || result.status !== 401) return result;

    let refreshed = await refreshAccessToken();
    // If refresh_token is expired/invalid, fall back to device-based token renewal
    if (!refreshed.ok && (refreshed.reason === 'invalid_refresh_token' || refreshed.status === 401)) {
      refreshed = await refreshAccessTokenViaDevice();
    }
    if (!refreshed.ok) {
      if (result.status === 401 || result.status === 403 || result.status === 423) {
        markSessionInvalid();
      }
      return {
        ok: false,
        status: 401,
        body: result.body || {},
        reason: refreshed.reason || 'refresh_failed'
      };
    }

    token = refreshed.accessToken || getAccessToken();
    if (!token) {
      markSessionInvalid();
      return { ok: false, status: 401, body: result.body || {}, reason: 'missing_access_token_after_refresh' };
    }
    result = await send(token);
    if (!result.ok && (result.status === 401 || result.status === 403 || result.status === 423)) {
      markSessionInvalid();
    }
    return result;
  } catch (err) {
    return { ok: false, status: 0, body: {}, reason: err.message || 'request_exception' };
  }
}

async function pushActionToCloud(action, payload) {
  const pushUrl = getProfilesPushUrl();
  if (!isLoggedIn()) {
    return { ok: false, skipped: true, reason: 'not_logged_in' };
  }
  if (!pushUrl) {
    return { ok: false, skipped: true, reason: 'push_url_not_configured' };
  }

  const requestPayload = {
    source: ANTY_SOURCE,
    appVersion: getAppVersion(),
    device: getDeviceInfo(),
    action,
    payload
  };
  const result = await fetchWithAuthRetry(pushUrl, requestPayload);
  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      reason: result.body?.error || result.reason || `push_failed_${result.status}`
    };
  }
  return { ok: true, status: result.status, body: result.body };
}

function applyRemoteMetadata(localId, payload, body) {
  const numericLocalId = Number(localId || payload?.profile?.localId || payload?.localId || 0);
  if (!numericLocalId) return;
  const remoteId = extractRemoteId(body);
  if (!remoteId) return;
  db.updateProfile(numericLocalId, {
    remote_id: remoteId,
    team_id: extractTeamId(body) || payload?.profile?.teamId || '',
    cloud_updated_at: extractCloudUpdatedAt(body) || new Date().toISOString()
  });
}

async function pushProfileUpsertNow(profile) {
  const normalized = normalizeProfileForPayload(profile);
  if (!normalized) {
    return { ok: false, reason: 'invalid_profile_payload' };
  }
  const result = await pushActionToCloud('profile_upsert', { profile: normalized });
  if (!result.ok) return result;
  applyRemoteMetadata(normalized.localId, { profile: normalized }, result.body);
  markCloudBootstrapped(true);
  return {
    ok: true,
    remoteId: extractRemoteId(result.body),
    teamId: extractTeamId(result.body),
    cloudUpdatedAt: extractCloudUpdatedAt(result.body)
  };
}

async function pushProfileDeleteNow(profile) {
  const normalized = normalizeProfileForPayload(profile);
  if (!normalized) {
    return { ok: false, reason: 'invalid_profile_payload' };
  }
  const payload = {
    localId: normalized.localId,
    remoteId: normalized.remoteId || '',
    teamId: normalized.teamId || '',
    modifiedAt: normalized.modifiedAt || new Date().toISOString(),
    profile: normalized
  };
  const result = await pushActionToCloud('profile_delete', payload);
  if (result.ok) markCloudBootstrapped(true);
  return result;
}

async function pushQueueToCloud(limit = 100) {
  const queue = db.listProfileSyncQueue(limit);

  if (!queue.length) {
    return { ok: true, pushed: 0, skipped: false };
  }
  if (!isLoggedIn()) {
    return { ok: false, pushed: 0, skipped: true, reason: 'not_logged_in' };
  }
  if (!getProfilesPushUrl()) {
    return { ok: false, pushed: 0, skipped: true, reason: 'push_url_not_configured' };
  }

  let pushed = 0;
  let failed = 0;
  for (const entry of queue) {
    const payload = parseJsonSafe(entry.payload || '{}');
    const result = await pushActionToCloud(entry.action, payload);
    if (!result.ok) {
      failed += 1;
      db.markProfileSyncFailed(entry.id, result.reason || 'push_failed');
      continue;
    }
    if (entry.action === 'profile_upsert') {
      applyRemoteMetadata(payload?.profile?.localId || payload?.localId, payload, result.body || {});
    }
    try {
      db.markProfileSyncDone(entry.id);
      pushed += 1;
    } catch (err) {
      failed += 1;
      db.markProfileSyncFailed(entry.id, err.message || 'push_exception');
    }
  }

  return { ok: failed === 0, pushed, failed };
}

/**
 * Один рядок із хмари → локальна БД (оновити, створити або видалити).
 * Спільне для повного pull і для серверного режиму, що тягне профіль перед стартом.
 * null — нічого не змінено.
 */
function applyCloudItem(cloud) {
  // A stale 'running' lock (a crash, force-quit, or renamed host left it behind) would
  // otherwise arrive as permanently "in use" and hide the launch button. Downgrade it
  // to 'ready' on the way in when no machine is credibly using it — no owner, our own
  // host, no launch timestamp, or an old one. A real launch re-asserts the lock in the
  // cloud, so a genuine remote session (recent timestamp on another host) is preserved.
  if (cloud.data.status === 'running' && isStaleRunningLock(cloud.data)) {
    cloud.data.status = 'ready';
    cloud.data.running_on = '';
  }

  const existing = db.getProfileByRemoteId(cloud.remoteId);

  if (cloud.deleted) {
    if (existing) {
      db.deleteProfile(existing.id);
      return { action: 'deleted', id: existing.id };
    }
    return null;
  }

  // Resolve proxy object → local proxy_id (findOrCreateProxy deduplicates by host+port+username+type)
  // Pull only SETS a proxy — it never clears one. If cloud returns null, the local
  // proxy_id is left untouched (proxy is local-first; cloud null may just mean the
  // push hasn't been processed yet or the profile predates proxy sync).
  const proxyData = cloud.data._proxy;
  delete cloud.data._proxy;
  if (proxyData && proxyData.host) {
    try {
      const proxy = db.findOrCreateProxy(proxyData);
      if (proxy) cloud.data.proxy_id = proxy.id;
    } catch (_) {
      // Non-fatal: proxy stays unset rather than blocking the whole pull
    }
  }

  if (existing) {
    // An empty tab list arriving from the cloud never clears one we already hold.
    // The web client does not send tabs at all, and the platform turns that absence
    // into an empty array, so a pull could wipe a session's restored tabs that the
    // desktop had saved correctly. Only a real, non-empty list replaces ours; the
    // desktop still clears its own tabs directly when a profile closes with none.
    if (Array.isArray(cloud.data.last_open_tabs) && cloud.data.last_open_tabs.length === 0) {
      let keptTabs = [];
      try { keptTabs = JSON.parse(existing.last_open_tabs || '[]'); } catch (_) { keptTabs = []; }
      if (Array.isArray(keptTabs) && keptTabs.length > 0) delete cloud.data.last_open_tabs;
    }
    // Warmup completion only ever goes 0 -> 1. The cloud still holds 0 for most
    // profiles, and the flag is set locally without queueing a push, so a pull would
    // hand that 0 straight back and re-open the warmup prompt on a profile that was
    // already warmed — then that 0 gets pushed on, which is how it spread.
    if (Number(cloud.data.warmup_completed) === 0 && Number(existing.warmup_completed) === 1) {
      delete cloud.data.warmup_completed;
    }
    db.updateProfile(existing.id, cloud.data);
    return { action: 'updated', id: existing.id };
  }

  const created = db.createProfile({
    name: cloud.data.name,
    start_page: cloud.data.start_page,
    notes: cloud.data.notes,
    tags: cloud.data.tags
  });
  // A profile arriving from the team is an already-used, aged profile — not a fresh
  // fingerprint that needs warming. Default it to "warmed" so pulling it does not
  // trigger a warmup that fills it with warmup cookies and overwrites the shared
  // (e.g. LinkedIn) session on the next push. Honoured once the cloud carries the flag.
  db.updateProfile(created.id, { ...cloud.data, warmup_completed: cloud.data.warmup_completed ?? 1 });
  return { action: 'created', id: created.id };
}

async function pullProfilesFromCloud(options = {}) {
  const pullUrl = getProfilesPullUrl();
  if (!isLoggedIn()) {
    return { ok: false, pulled: 0, skipped: true, reason: 'not_logged_in' };
  }
  if (!pullUrl) {
    return { ok: false, pulled: 0, skipped: true, reason: 'pull_url_not_configured' };
  }

  // Refuse to pull without a tenancy scope. Rows would be created with an empty
  // owner_scope, invisible to every tenant, and the next pull would create them all
  // over again because the scoped remote-id lookup cannot see them either.
  if (!db.resolveActiveScope()) {
    return { ok: false, pulled: 0, skipped: true, reason: 'no_active_scope' };
  }

  const result = await fetchWithAuthRetry(pullUrl, {
    source: ANTY_SOURCE,
    appVersion: getAppVersion(),
    device: getDeviceInfo(),
    cursor: options.fullPull ? '' : getSyncCursor()
  });
  if (!result.ok) {
    return { ok: false, pulled: 0, reason: result.body?.error || result.reason || `pull_failed_${result.status}` };
  }

  const items = extractProfilesList(result.body);
  let pulled = 0;
  const seenTeamIds = new Set();
  for (const item of items) {
    const cloud = normalizeCloudProfile(item);
    if (!cloud.remoteId) continue;
    if (cloud.teamId) seenTeamIds.add(cloud.teamId);

    if (applyCloudItem(cloud)) pulled += 1;
  }

  // The platform just served these rows for this session's token, so a single team
  // id across them identifies the local store's owner beyond doubt. That is a firmer
  // basis than the login payload, which is not known to carry an id — and it moves
  // the tenancy scope off the name-derived key, where a same-named team could
  // otherwise collide. Skipped when the response mixes teams, since then it proves
  // nothing about ownership.
  if (seenTeamIds.size === 1) {
    try {
      db.promoteScopeToTeamId([...seenTeamIds][0]);
    } catch (err) {
      console.error('[Sync] Scope promotion failed:', err.message);
    }
  }

  const cursor = extractCursor(result.body);
  if (cursor) setSyncCursor(cursor);
  else if (items.length > 0) setSyncCursor(new Date().toISOString());

  return { ok: true, pulled, cursor: getSyncCursor(), fullPull: Boolean(options.fullPull) };
}

async function runFullSync(options = {}) {
  // Серверний режим «хмара — джерело правди»: жодного повного синку, див. CLOUD_SOURCE.
  if (CLOUD_SOURCE) {
    return { ok: true, skipped: true, reason: 'cloud_source_mode' };
  }
  if (syncInProgress) {
    return { ok: false, skipped: true, reason: 'sync_in_progress', lastSyncResult };
  }
  syncInProgress = true;
  try {
    const push = await pushQueueToCloud(options.limit || 100);
    const pull = await pullProfilesFromCloud({ fullPull: Boolean(options.fullPull) });
    const pushAfterPull = await pushQueueToCloud(options.limit || 100);
    const result = {
      ok: Boolean(push.ok && pull.ok && pushAfterPull.ok),
      push,
      pull,
      pushAfterPull,
      at: new Date().toISOString()
    };
    if (result.ok) {
      markCloudBootstrapped(true);
    } else if (isCloudProfilesRequired()) {
      markCloudBootstrapped(false);
    }
    lastSyncResult = result;
    return result;
  } finally {
    syncInProgress = false;
  }
}

async function ensureCloudReady(options = {}) {
  const required = isCloudProfilesRequired();
  if (!required) {
    return { ok: true, required: false, skipped: true, reason: 'cloud_mode_optional' };
  }
  if (!isLoggedIn()) {
    return { ok: false, required: true, reason: 'not_logged_in' };
  }
  if (!getProfilesPushUrl()) {
    return { ok: false, required: true, reason: 'profiles_endpoints_not_configured' };
  }

  if (options.forceBootstrap) {
    const result = await runFullSync({ limit: options.limit || 100 });
    if (!result.ok) {
      return {
        ok: false,
        required: true,
        reason: result?.pull?.reason || result?.push?.reason || result?.pushAfterPull?.reason || result?.reason || 'cloud_sync_failed',
        result
      };
    }
    return { ok: true, required: true, result };
  }

  return { ok: true, required: true, skipped: true, reason: 'cloud_push_ready' };
}

function scheduleSync(delayMs = 1200) {
  if (syncScheduled) clearTimeout(syncScheduled);
  syncScheduled = setTimeout(() => {
    syncScheduled = null;
    void runFullSync();
  }, Math.max(100, Number(delayMs) || 1200));
}

function getSyncStatus() {
  return {
    inProgress: syncInProgress,
    cloudRequired: isCloudProfilesRequired(),
    cloudBootstrapped: isCloudBootstrapped(),
    pushUrlConfigured: Boolean(getProfilesPushUrl()),
    pullUrlConfigured: Boolean(getProfilesPullUrl()),
    cursor: getSyncCursor(),
    queueSize: db.listProfileSyncQueue(500).length,
    lastSyncResult
  };
}


// ── Серверний режим «хмара — джерело правди» (ANTY_CLOUD_SOURCE=1) ────────────

const CLOUD_PULL_MAX_PAGES = 50;

/** Сесія без ручного входу: токени з БД, а коли їх немає — device-token цього пристрою. */
async function ensureCloudSession() {
  if (isLoggedIn()) return { ok: true };
  const renewed = await refreshAccessTokenViaDevice();
  return renewed.ok ? { ok: true } : { ok: false, reason: renewed.reason || 'device_token_failed' };
}

/**
 * Свіжий рядок профілю з хмари за remote_id — сирим (як його віддає pull) і
 * нормалізованим. Pull віддає команду пачками за updated_at, тож гортаємо до збігу.
 */
async function fetchCloudProfile(remoteId) {
  const wanted = String(remoteId || '').trim();
  if (!wanted) return { ok: false, reason: 'no_remote_id' };
  const pullUrl = getProfilesPullUrl();
  if (!pullUrl) return { ok: false, reason: 'pull_url_not_configured' };
  const session = await ensureCloudSession();
  if (!session.ok) return { ok: false, reason: session.reason };

  let cursor = '';
  for (let page = 0; page < CLOUD_PULL_MAX_PAGES; page += 1) {
    // remoteId: платформа віддає лише цей рядок замість усієї команди (17,8 МБ
    // на кожне відкриття й закриття профілю, таск платформи 97540513). Платформа,
    // що поля не знає, віддасть усе — тоді шукаємо в сторінках, як і раніше.
    const result = await fetchWithAuthRetry(pullUrl, {
      source: ANTY_SOURCE,
      appVersion: getAppVersion(),
      device: getDeviceInfo(),
      cursor,
      remoteId: wanted,
    });
    if (!result.ok) {
      return { ok: false, reason: result.body?.error || result.reason || `pull_failed_${result.status}` };
    }
    const items = extractProfilesList(result.body);
    const raw = items.find((item) => String(item?.remoteId || item?.id || '') === wanted);
    if (raw) return { ok: true, raw, cloud: normalizeCloudProfile(raw) };
    const next = extractCursor(result.body);
    if (!items.length || !next || next === cursor) break;
    cursor = next;
  }
  return { ok: false, reason: 'not_found_in_cloud' };
}

/** Профіль відкритий на іншій машині (не наш хост, лок не застарів). */
function isRunningElsewhere(cloud) {
  return cloud?.data?.status === 'running' && !isStaleRunningLock(cloud.data);
}

/**
 * Перед стартом: локальна копія стає такою, як у хмарі (відбиток, UA, проксі,
 * кукі, storage_state). Для remote_id, якого тут ще немає, — створює копію.
 */
async function adoptCloudProfile(remoteId) {
  const fetched = await fetchCloudProfile(remoteId);
  if (!fetched.ok) return fetched;
  if (fetched.cloud.deleted) return { ok: false, reason: 'deleted_in_cloud' };
  const busy = isRunningElsewhere(fetched.cloud);
  const applied = applyCloudItem(fetched.cloud);
  const profile = applied ? db.getProfile(applied.id) : db.getProfileByRemoteId(remoteId);
  return { ok: Boolean(profile), profile, action: applied?.action || 'unchanged', runningElsewhere: busy,
    runningOn: fetched.cloud.data.running_on || '' };
}

/**
 * Після стопу: у хмарний рядок іде лише сесія — cookies, storage_state,
 * last_launched_at. Решта (відбиток, проксі, назва, статус) лишається хмарною.
 * Нічого не пише, якщо профіль тим часом відкрили на іншій машині.
 */
async function pushCloudSession(profile) {
  if (!profile?.remote_id) return { ok: false, skipped: true, reason: 'no_remote_id' };
  const fetched = await fetchCloudProfile(profile.remote_id);
  if (!fetched.ok) return fetched;
  if (fetched.cloud.deleted) return { ok: false, skipped: true, reason: 'deleted_in_cloud' };
  if (isRunningElsewhere(fetched.cloud)) {
    return { ok: false, skipped: true, reason: 'running_elsewhere', runningOn: fetched.cloud.data.running_on || '' };
  }
  // Серверний стоп зберігає живу сесію в storage_state; поле cookies могло лишитися
  // від минулого візиту, тож кукі беремо звідти, коли вони там є.
  const storageState = parseJsonSafe(profile.storage_state || '{}') || {};
  const liveCookies = Array.isArray(storageState.cookies) && storageState.cookies.length ? storageState.cookies : null;
  const payload = {
    ...fetched.raw,
    localId: profile.id,
    remoteId: profile.remote_id,
    cookies: liveCookies || parseJsonSafe(profile.cookies || '[]') || [],
    storageState,
    lastLaunchedAt: profile.last_launched_at || fetched.raw.lastLaunchedAt || '',
    createdByName: fetched.raw.createdBy?.name || '',
  };
  delete payload.createdBy;
  const result = await pushActionToCloud('profile_upsert', { profile: payload });
  if (result.ok) {
    const updatedAt = extractCloudUpdatedAt(result.body);
    if (updatedAt) db.updateProfile(profile.id, { cloud_updated_at: updatedAt });
  }
  return result;
}

module.exports = {
  CLOUD_SOURCE,
  fetchCloudProfile,
  adoptCloudProfile,
  pushCloudSession,
  ensureCloudSession,
  isCloudProfilesRequired,
  ensureCloudReady,
  onLocalProfileUpsert,
  onLocalProfileDelete,
  pushProfileUpsertNow,
  pushProfileDeleteNow,
  runFullSync,
  scheduleSync,
  getSyncStatus
};
