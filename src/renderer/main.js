// Переклад для рядків, які склеюються в коді з числом чи імʼям (решту перекладає i18n.js сам).
const tr = (source, ...values) => (window.i18n ? window.i18n.t(source, ...values)
  : source.replace(/\{(\d+)\}/g, (_, i) => values[Number(i)] ?? ''));
// ===== Anty Browser — Renderer UI Logic =====

let profiles = [];
let proxies = [];
let folders = [];
let groups = [];
let tags = [];
let selectedProfileId = null;
let runningProfiles = new Set();
let pendingProfiles = new Set(); // profiles being launched/stopped (prevents double-click)
const fbStates = new Map(); // profileId → стан FB Connect з платформи (fb-connect.js)
let accountState = null;
let mandatoryUpdateRequired = false;
let mandatoryUpdateOpenInProgress = false;
let availableUpdateInfo = null;
let proxyLocaleBackfillRunning = false;
let profileCloudSyncRunning = false;
let autoSaveTimer = null;
let editorRefreshPending = false;
let autoSaveInFlight = false;
let autoSaveQueued = false;
let suppressAutoSave = false;
let activePlatformTab = 'all';
const DEFAULT_PLATFORM_STORAGE_KEY = 'anty.defaultPlatformTab';
const PROFILE_FILTER_STORAGE_KEY = 'anty.profileFilter';
const SUPPORTED_PLATFORM_TABS = new Set(['all', 'instagram', 'linkedin', 'facebook']);
const PROXY_LOCALE_REFRESH_INTERVAL_MS = 20 * 1000;
let mandatoryUpdateFlow = {
  version: null,
  currentVersion: null,
  downloading: false,
  downloaded: false,
  progress: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  error: '',
  installerOpened: false,
};
// How many downloads of the installer have vanished before they could be opened. Kept
// out of mandatoryUpdateFlow on purpose: showMandatoryUpdateModal rebuilds that object,
// and a counter inside it came back undefined → NaN, so the limit below never hit and the
// update re-downloaded endlessly (caught in a test with the file deleted every time).
let missingInstallerCount = 0;
const RELEASES_PAGE_URL = 'https://github.com/pavlo-ch/anty/releases/latest';
// A vanished installer is fetched again and opened straight away, up to this many times,
// before the user is sent to the releases page.
const MAX_INSTALLER_REDOWNLOADS = 3;

// ===== INITIALIZATION =====
document.addEventListener('DOMContentLoaded', async () => {
  applyPlatformClass();
  setupEventListeners();
  setActivePlatformTab(loadStoredPlatformTab(), { save: false, render: false });
  // Restore the saved filter before the first render, so a reload comes back to the
  // same view instead of silently resetting to every profile.
  activeFilter = loadStoredProfileFilter();
  updateFilterBtnState();
  window.api.onUpdateStatus(handleUpdateStatus);
  await renderAppVersion();
  
  window.api.onProfileStatus((data) => {
    if (data.status === 'running') {
      runningProfiles.add(data.profileId);
    } else {
      runningProfiles.delete(data.profileId);
    }
    const profileIndex = profiles.findIndex((p) => p.id === data.profileId);
    if (profileIndex >= 0) {
      profiles[profileIndex] = {
        ...profiles[profileIndex],
        status: data.status === 'running' ? 'running' : 'ready',
        running_on: data.status === 'running' ? profiles[profileIndex].running_on : '',
      };
    }
    renderProfilesList();
    if (selectedProfileId === data.profileId) {
      if (isEditingProfile()) editorRefreshPending = true;
      else loadProfileEditor(data.profileId);
    }
  });

  // Launch handed over from the web build (anty:// link). The launcher itself
  // reports running state through onProfileStatus; this only explains outcomes
  // the user would otherwise see as the app opening and doing nothing.
  window.api.onDeepLinkLaunch?.(async (data) => {
    if (data?.ok) {
      showToast(data.alreadyRunning
        ? `${data.name || 'Profile'} is already running`
        : `Launching ${data.name || 'profile'} from the web`, 'success');
      await loadData();
      renderProfilesList(document.getElementById('search-input')?.value || '');
      if (data.profileId) selectProfile(data.profileId);
      return;
    }
    if (data?.reason === 'login_required') {
      showLoginModal();
      showToast('Log in to launch profiles from the web', 'error');
      return;
    }
    if (data?.reason === 'not_found') {
      showToast('That profile is not in your account yet — try syncing', 'error');
      return;
    }
    if (data?.reason === 'running_elsewhere') {
      showToast(`${data.name || 'Profile'} is already running on another device`, 'error');
      return;
    }
    showToast(data?.error || 'Could not launch the profile', 'error');
  });

  try {
    const startupUpdate = await window.api.startupUpdateCheck();
    if (startupUpdate?.required) {
      showMandatoryUpdateModal({ ...startupUpdate, mandatory: true });
    } else if (startupUpdate?.available) {
      // Offered, not imposed — it waits on the Settings button instead.
      availableUpdateInfo = {
        version: startupUpdate.version || null,
        currentVersion: startupUpdate.currentVersion || null,
        mandatory: false,
        downloaded: false,
        localFilePath: null,
      };
      renderSettingsUpdateButton();
    }
  } catch (err) {
    console.error('Startup update check failed:', err);
  }

  const isLoggedIn = await maybeShowLoginModal();
  if (!isLoggedIn) return;

  await loadData();
  renderProfilesList();
  void backfillProxyLocaleForExistingProfiles();
  void runProfileCloudSync({ silent: true, fullPull: true });
  await refreshAccountPage();

  // Auto-refresh: reload local profiles every 15s (picks up API-created profiles and team changes)
  setInterval(async () => {
    await loadData();
    renderProfilesList(document.getElementById('search-input')?.value || '');
  }, 15000);

  // Auto cloud sync every 10 s, so a teammate's launch shows up within seconds. The pull
  // is cursor-based — only rows changed since the last one come back — so it stays cheap.
  setInterval(() => {
    void runProfileCloudSync({ silent: true });
  }, 10000);

  // Keep country flag/timezone fresh when proxy IP rotation changes geolocation.
  setInterval(() => {
    void backfillProxyLocaleForExistingProfiles({ force: true });
  }, PROXY_LOCALE_REFRESH_INTERVAL_MS);
});

function applyPlatformClass() {
  const platform = String(window.api.platform || '').trim();
  if (!platform) return;
  document.body.classList.add(`platform-${platform}`);
}

async function renderAppVersion() {
  try {
    const version = await window.api.getAppVersion();
    if (!version) return;
    const normalized = String(version).startsWith('v') ? String(version) : `v${version}`;
    const navSettingsVersion = document.getElementById('nav-settings-version');
    if (navSettingsVersion) navSettingsVersion.textContent = normalized;
    const settingsVersion = document.getElementById('settings-version');
    if (settingsVersion) settingsVersion.textContent = normalized;
  } catch (err) {
    console.error('Failed to load app version:', err);
  }
}

/** Людина зараз щось змінює в профілі: курсор у полі або зміна ще не збережена. */
function isEditingProfile() {
  if (autoSaveTimer || autoSaveInFlight || autoSaveQueued) return true;
  if (pendingProxySave || proxySavesInFlight > 0) return true;
  const el = document.activeElement;
  if (!el || el === document.body) return false;
  if (el.id === 'search-input') return false;
  const field = el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
  return field && Boolean(el.closest('#page-profiles'));
}

async function loadData() {
  try {
    [profiles, proxies, folders, groups, tags] = await Promise.all([
      window.api.getProfiles(),
      window.api.getProxies(),
      window.api.getFolders(),
      window.api.getGroups(),
      window.api.getTags ? window.api.getTags() : Promise.resolve([])
    ]);
    const running = await window.api.getRunningProfiles();
    runningProfiles = new Set(running);
  } catch (err) {
    if (isLoginRequiredError(err)) {
      showLoginModal();
      return;
    }
    console.error('Failed to load data:', err);
  }
}

async function runProfileCloudSync(options = {}) {
  if (!window.api.runProfileCloudSync || profileCloudSyncRunning) return;
  profileCloudSyncRunning = true;
  try {
    const result = await window.api.runProfileCloudSync(options);
    const pulled = Number(result?.pull?.pulled || 0);
    if (pulled > 0) {
      await loadData();
      renderProfilesList(document.getElementById('search-input')?.value || '');
      if (selectedProfileId) editorRefreshPending = true;
    }
    // Редактор перемальовується, лише коли людина в ньому нічого не набирає. Синк іде
    // кожні 10 с і приносить навіть наші власні збереження, тож перемальовування під
    // час набору скидало поле, в яке писали.
    if (editorRefreshPending && selectedProfileId && !isEditingProfile()) {
      editorRefreshPending = false;
      await loadProfileEditor(selectedProfileId);
    }

    if (options.silent) return;
    if (result?.ok) {
      showToast(`Cloud sync completed${pulled > 0 ? ` (${pulled} profiles updated)` : ''}`, 'success');
      return;
    }
    if (!result?.skipped) {
      const reason = result?.pull?.reason || result?.push?.reason || result?.reason || 'sync_failed';
      showToast(`Cloud sync failed: ${reason}`, 'error');
    }
  } catch (err) {
    if (!options.silent) {
      showToast(`Cloud sync failed: ${err.message || 'unknown_error'}`, 'error');
    }
  } finally {
    profileCloudSyncRunning = false;
  }
}

// ===== EVENT LISTENERS =====
function setupEventListeners() {
  // Sidebar navigation
  document.querySelectorAll('.nav-btn[data-page]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.disabled === 'true') return;
      const page = btn.dataset.page;
      if (page === 'feedback') {
        void window.api.openExternal('https://t.me/nayborovskiy');
        return;
      }
      document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
      const pageEl = document.getElementById(`page-${page}`);
      if (pageEl) pageEl.classList.add('active');
      if (page === 'proxy') {
        void renderProxyList();
      }
      if (page === 'extensions') {
        void renderExtensionList();
      }
      if (page === 'account') {
        refreshAccountPage();
      }
      if (page === 'settings') {
        refreshSettingsPage();
      }
    });
  });

  // Tab bar tabs
  document.querySelectorAll('.tab[data-tab]').forEach(tab => {
    tab.addEventListener('click', () => {
      setActivePlatformTab(tab.dataset.tab || 'all');
    });
  });

  // New Profile buttons
  document.getElementById('btn-new-profile').addEventListener('click', createNewProfile);
  document.getElementById('btn-empty-new-profile')?.addEventListener('click', createNewProfile);

  // Profile editor tabs
  document.querySelectorAll('.editor-tab[data-editor-tab]').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.editor-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      document.querySelectorAll('.editor-tab-content').forEach(c => c.classList.remove('active'));
      const content = document.getElementById(`tab-${tab.dataset.editorTab}`);
      if (content) content.classList.add('active');
    });
  });

  // Info tabs
  document.querySelectorAll('.info-tab[data-info-tab]').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.info-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      document.querySelectorAll('.info-tab-content').forEach(c => c.classList.remove('active'));
      const content = document.getElementById(`info-tab-${tab.dataset.infoTab}`);
      if (content) content.classList.add('active');
    });
  });

  // Profile actions
  document.getElementById('btn-delete-profile')?.addEventListener('click', () => {
    if (selectedProfileId) confirmDeleteProfile(selectedProfileId);
  });
  document.getElementById('btn-open-profile').addEventListener('click', () => {
    if (selectedProfileId) {
      if (runningProfiles.has(selectedProfileId)) {
        stopProfile(selectedProfileId);
      } else {
        launchProfile(selectedProfileId);
      }
    }
  });

  // Advanced tab — Parse UA button
  document.getElementById('btn-parse-ua')?.addEventListener('click', () => {
    const ua = document.getElementById('editor-useragent')?.value?.trim();
    if (!ua) return;
    // Ask main process to parse UA and return matching fingerprint fields
    window.api?.parseUA?.(ua).then(parsed => {
      if (!parsed) return;
      if (parsed.webglVendor) document.getElementById('editor-webgl-vendor').value = parsed.webglVendor;
      if (parsed.webglRenderer) document.getElementById('editor-webgl-renderer').value = parsed.webglRenderer;
      if (parsed.cpuCores) document.getElementById('editor-cpu-cores').value = parsed.cpuCores;
      if (parsed.memoryGb) document.getElementById('editor-memory-gb').value = parsed.memoryGb;
      if (parsed.screenWidth) document.getElementById('editor-screen-w').value = parsed.screenWidth;
      if (parsed.screenHeight) document.getElementById('editor-screen-h').value = parsed.screenHeight;
      scheduleAutoSave(300);
    }).catch(() => {});
  });

  // Advanced tab — Regenerate fingerprint button
  document.getElementById('btn-regen-fp')?.addEventListener('click', async () => {
    if (!selectedProfileId) return;
    const newFp = await window.api?.regenerateFingerprint?.(selectedProfileId);
    if (!newFp) return;
    // Reload editor with new fingerprint
    const profile = profiles.find(p => p.id === selectedProfileId);
    if (profile) {
      profile.fingerprint = JSON.stringify(newFp);
      loadProfileIntoEditor(profile);
      scheduleAutoSave(300);
    }
  });

  // Open the profile's start page in a no-CDP window, for sites that block the
  // automated browser (Google sign-in, Cloudflare-gated sites like blackhatworld).
  document.getElementById('btn-google-login')?.addEventListener('click', async () => {
    if (!selectedProfileId) return;
    const btn = document.getElementById('btn-google-login');
    const original = btn.textContent;
    const url = (document.getElementById('editor-start-page')?.value || '').trim();
    btn.disabled = true;
    btn.textContent = 'Window open — close it when done…';
    showToast('Opening a plain Chrome window (no automation). Close it when done.', 'info');
    try {
      const result = await window.api.manualLoginProfile(selectedProfileId, url ? { url } : {});
      if (result?.success) showToast('Window closed. Any session was saved to this profile.', 'success');
      else showToast(result?.error || 'Could not open the window', 'error');
    } catch (err) {
      showToast('Failed: ' + err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // Anti-detect engine (Fortress): download on demand, Windows only.
  // Solves Google sign-in inside the normal browser; Cloudflare sites still need the
  // no-CDP window, so the copy here deliberately does not promise otherwise.
  const engineBtn = document.getElementById('settings-engine-btn');
  const engineSub = document.getElementById('settings-engine-sub');
  const renderEngineStatus = (st) => {
    if (!engineBtn || !engineSub) return;
    if (!st?.supported) {
      engineSub.textContent = st?.reason || 'Not supported on this platform.';
      engineBtn.style.display = 'none';
      return;
    }
    engineBtn.style.display = '';
    if (st.installed) {
      engineSub.textContent = 'Installed — Google sign-in works in the normal browser.';
      engineBtn.textContent = 'Installed';
      engineBtn.disabled = true;
    } else {
      engineSub.textContent = 'Not installed. Downloads ~235 MB, checksum-verified.';
      engineBtn.textContent = 'Install';
      engineBtn.disabled = false;
    }
  };
  window.api?.onEngineProgress?.(({ stage, detail }) => {
    if (engineSub && stage !== 'done') engineSub.textContent = detail || stage;
  });
  engineBtn?.addEventListener('click', async () => {
    engineBtn.disabled = true;
    engineBtn.textContent = 'Installing…';
    try {
      const res = await window.api.installEngine();
      if (res?.ok) showToast('Anti-detect engine installed', 'success');
      else showToast(res?.error || 'Install failed', 'error');
    } catch (err) {
      showToast('Install failed: ' + err.message, 'error');
    }
    renderEngineStatus(await window.api.getEngineStatus().catch(() => null));
  });
  window.api?.getEngineStatus?.().then(renderEngineStatus).catch(() => {});

  // Cookies — browse files click
  document.getElementById('cookies-browse-btn')?.addEventListener('click', () => {
    document.getElementById('cookies-file-input')?.click();
  });

  // Cookies — file input change (selected via browser dialog)
  document.getElementById('cookies-file-input')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    readCookiesFile(file);
    e.target.value = '';
  });

  // Cookies — drag & drop on dropzone
  const dropzone = document.getElementById('cookies-dropzone');
  dropzone?.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-over');
  });
  dropzone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  dropzone?.addEventListener('dragleave', (e) => {
    if (!dropzone.contains(e.relatedTarget)) {
      dropzone.classList.remove('drag-over');
    }
  });
  dropzone?.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    readCookiesFile(file);
  });

  // Cookies toggle text/dropzone view
  document.getElementById('cookies-text-toggle').addEventListener('click', () => {
    const textarea = document.getElementById('cookies-textarea');
    const content = document.querySelector('.cookies-dropzone-content');
    if (textarea.style.display === 'none') {
      textarea.style.display = 'block';
      content.style.display = 'none';
    } else {
      textarea.style.display = 'none';
      content.style.display = 'block';
    }
  });

  // Search
  document.getElementById('search-input').addEventListener('input', (e) => {
    renderProfilesList(e.target.value);
  });

  // Platform selector → update start_page only
  document.getElementById('editor-platform')?.addEventListener('change', () => renderFbBlock());
  document.getElementById('btn-fb-connect')?.addEventListener('click', () => void onFbConnectClick());
  document.getElementById('editor-platform')?.addEventListener('change', (e) => {
    const platform = e.target.value;
    const platformUrls = {
      instagram: 'https://www.instagram.com',
      facebook:  'https://www.facebook.com',
      linkedin:  'https://www.linkedin.com',
    };
    const startPageEl = document.getElementById('editor-start-page');
    const url = platformUrls[platform];
    if (url) {
      if (startPageEl) startPageEl.value = url;
    } else if (startPageEl && /(instagram|facebook|linkedin)\.com/i.test(startPageEl.value)) {
      // Платформу визначає стартова сторінка (getProfilePlatform): поки вона
      // linkedin.com, «Other» після збереження знову ставав LinkedIn.
      startPageEl.value = 'https://whoer.net';
    }
    scheduleAutoSave(120);
  });

  // Auto-save proxy when user finishes editing the field
  // Проксі зберігається одразу, як його вставили чи дописали (пауза 600 мс), а не
  // на виході з поля: інакше людина встигала перейти на інший профіль, і проксі
  // лягав туди.
  document.getElementById('editor-proxy-value').addEventListener('input', () => scheduleProxySave(600));
  document.getElementById('editor-proxy-value').addEventListener('blur', () => flushProxySave());
  document.getElementById('editor-proxy-type').addEventListener('change', () => {
    if (document.getElementById('editor-proxy-value').value.trim()) scheduleProxySave(0);
  });

  // Check proxy
  setProxyCheckState('idle');
  document.getElementById('btn-check-proxy').addEventListener('click', () => checkCurrentProxy());
  // Інший проксі в полі — старий результат перевірки до нього не стосується.
  document.getElementById('editor-proxy-value').addEventListener('input', () => setProxyCheckState('idle'));
  document.getElementById('editor-proxy-type').addEventListener('change', () => setProxyCheckState('idle'));

  // (proxy library select removed — proxy is per-profile only)

  const autoSaveOnInputIds = [
    'editor-profile-name',
    'editor-start-page',
    'editor-warmup-url',
    'editor-tags',
    'profile-notes'
  ];
  autoSaveOnInputIds.forEach((id) => {
    document.getElementById(id)?.addEventListener('input', () => scheduleAutoSave(500));
    document.getElementById(id)?.addEventListener('change', () => scheduleAutoSave(120));
  });

  const autoSaveOnChangeIds = [
    'editor-folder',
    'editor-group',
    'editor-import-expired'
  ];

  document.getElementById('editor-created-by')?.addEventListener('input', () => scheduleAutoSave(600));
  autoSaveOnChangeIds.forEach((id) => {
    document.getElementById(id)?.addEventListener('change', () => scheduleAutoSave(120));
  });

  // Fingerprint mode selects — were missing, changes were silently lost
  const fpSelectIds = [
    'editor-canvas-mode',
    'editor-audio-mode',
    'editor-fonts-mode',
    'editor-webrtc-mode',
    'editor-media-mode',
    'editor-geo-mode',
    'editor-start-action',
  ];
  fpSelectIds.forEach((id) => {
    document.getElementById(id)?.addEventListener('change', () => scheduleAutoSave(120));
  });

  // Hardware / locale inputs — were missing too
  const fpInputIds = [
    'editor-cpu-cores',
    'editor-memory-gb',
    'editor-screen-w',
    'editor-screen-h',
    'editor-language',
    'editor-timezone',
    'editor-webgl-vendor',
    'editor-webgl-renderer',
  ];
  fpInputIds.forEach((id) => {
    document.getElementById(id)?.addEventListener('input', () => scheduleAutoSave(600));
    document.getElementById(id)?.addEventListener('change', () => scheduleAutoSave(150));
  });

  // UA textarea — save on change
  document.getElementById('editor-useragent')?.addEventListener('input', () => scheduleAutoSave(800));
  document.getElementById('editor-useragent')?.addEventListener('change', () => scheduleAutoSave(300));

  document.getElementById('cookies-textarea')?.addEventListener('input', () => scheduleAutoSave(800));
  document.getElementById('cookies-textarea')?.addEventListener('change', () => scheduleAutoSave(120));

  // Import proxy from clipboard

  // Copy profile name to clipboard
  document.getElementById('btn-copy-profile')?.addEventListener('click', copyProfileName);

  // Copy profile info to clipboard
  document.getElementById('btn-copy-info')?.addEventListener('click', copyProfileInfo);

  // Sort / Filter
  document.getElementById('btn-sort')?.addEventListener('click', toggleSortMenu);
  document.getElementById('btn-filter')?.addEventListener('click', toggleFilterMenu);

  // IP Change Link — open in browser
  // (ip change link removed)

  // Geo mode — show/hide manual coordinate fields
  document.getElementById('editor-geo-mode')?.addEventListener('change', (e) => {
    toggleGeoManualFields(e.target.value);
    scheduleAutoSave(120);
  });

  // Geo manual coordinate inputs auto-save
  document.getElementById('editor-geo-lat')?.addEventListener('input', () => scheduleAutoSave(600));
  document.getElementById('editor-geo-lon')?.addEventListener('input', () => scheduleAutoSave(600));

  // Settings page buttons
  document.getElementById('btn-settings-check-update')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-settings-check-update');
    if (availableUpdateInfo) {
      showMandatoryUpdateModal(availableUpdateInfo);
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Checking...';
    try {
      await window.api.checkAppUpdates();
      showToast('Update check started', 'success');
    } catch (err) {
      // Show a clean message — the raw electron-updater error is too technical for users
      showToast('Could not check for updates. Try again later.', 'error');
      console.error('[Update] check failed:', err);
    } finally {
      btn.disabled = false;
      renderSettingsUpdateButton();
    }
  });
  document.getElementById('btn-settings-open-data')?.addEventListener('click', async () => {
    const result = await window.api.openUserData?.();
    if (result && !result.ok) showToast('Could not open folder: ' + result.message, 'error');
  });
  document.getElementById('btn-settings-logout')?.addEventListener('click', logoutAccount);
  document.getElementById('settings-default-platform')?.addEventListener('change', (e) => {
    setActivePlatformTab(e.target.value, { save: true, render: true });
  });
  const languageSelect = document.getElementById('settings-language');
  if (languageSelect && window.i18n) {
    languageSelect.value = window.i18n.stored();
    languageSelect.addEventListener('change', (e) => window.i18n.setLanguage(e.target.value));
  }

  // Account
  document.getElementById('btn-account-logout')?.addEventListener('click', logoutAccount);

  document.getElementById('btn-modal-login')?.addEventListener('click', loginFromModal);
  document.getElementById('btn-modal-reopen-auth')?.addEventListener('click', async () => {
    await window.api.reopenAuthUrl?.();
  });

  document.getElementById('btn-update-lock-install')?.addEventListener('click', handleMandatoryUpdatePrimaryAction);
  document.getElementById('btn-update-lock-restart')?.addEventListener('click', handleMandatoryRestartAction);
  document.getElementById('btn-update-lock-later')?.addEventListener('click', () => {
    hideUpdateModal();
  });
}

// ===== PROFILE CRUD =====
function clearAutoSaveTimer() {
  if (autoSaveTimer) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
}

function scheduleAutoSave(delayMs = 400) {
  if (suppressAutoSave || !selectedProfileId) return;
  clearAutoSaveTimer();
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null;
    void persistSelectedProfile({ isAuto: true, silentSuccess: true });
  }, Math.max(80, Number(delayMs) || 400));
}

function parseTagsInput(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  const names = text.split(',').map((part) => part.trim()).filter(Boolean);
  return Array.from(new Set(names.map((name) => name.slice(0, 64))));
}

function extractTagNames(tagsValue) {
  if (!Array.isArray(tagsValue) || !tagsValue.length) return [];
  return tagsValue.map((entry) => {
    if (entry && typeof entry === 'object') return String(entry.name || '').trim().toLowerCase();
    return String(entry || '').trim().toLowerCase();
  }).filter(Boolean);
}

function getProfilePlatform(profile) {
  const startPage = String(profile?.start_page || '').toLowerCase();
  const tagNames = extractTagNames(profile?.tags || []);

  if (startPage.includes('instagram.com') || tagNames.some((tag) => tag.includes('instagram') || tag === 'ig')) {
    return 'instagram';
  }
  if (startPage.includes('linkedin.com') || tagNames.some((tag) => tag.includes('linkedin') || tag === 'li')) {
    return 'linkedin';
  }
  if (startPage.includes('facebook.com') || tagNames.some((tag) => tag.includes('facebook') || tag === 'fb')) {
    return 'facebook';
  }
  return 'other';
}

function normalizePlatformTab(value) {
  const tab = String(value || '').trim().toLowerCase();
  return SUPPORTED_PLATFORM_TABS.has(tab) ? tab : 'all';
}

function loadStoredPlatformTab() {
  try {
    return normalizePlatformTab(localStorage.getItem(DEFAULT_PLATFORM_STORAGE_KEY));
  } catch {
    return 'all';
  }
}

function saveStoredPlatformTab(value) {
  try {
    localStorage.setItem(DEFAULT_PLATFORM_STORAGE_KEY, normalizePlatformTab(value));
  } catch {
    // Ignore storage errors
  }
}

function syncPlatformControls() {
  document.querySelectorAll('.tab[data-tab]').forEach((tab) => {
    tab.classList.toggle('active', (tab.dataset.tab || 'all') === activePlatformTab);
  });

  const settingsSelect = document.getElementById('settings-default-platform');
  if (settingsSelect && settingsSelect.value !== activePlatformTab) {
    settingsSelect.value = activePlatformTab;
  }
}

function setActivePlatformTab(value, { save = true, render = true } = {}) {
  activePlatformTab = normalizePlatformTab(value);
  syncPlatformControls();
  if (save) saveStoredPlatformTab(activePlatformTab);
  if (render) {
    renderProfilesList(document.getElementById('search-input')?.value || '');
  }
}

function formatTagsInput(tagsValue) {
  if (!Array.isArray(tagsValue) || !tagsValue.length) return '';
  const names = tagsValue.map((entry) => {
    if (entry && typeof entry === 'object') return String(entry.name || '').trim();
    return String(entry || '').trim();
  }).filter(Boolean);
  return Array.from(new Set(names)).join(', ');
}

function populateTagSuggestions() {
  const list = document.getElementById('tags-suggestions');
  if (!list) return;
  list.innerHTML = (Array.isArray(tags) ? tags : [])
    .map((tag) => `<option value="${escapeHtml(tag?.name || '')}"></option>`)
    .join('');
}

function collectProfileEditorData() {
  const folderVal = document.getElementById('editor-folder').value;
  const groupVal = document.getElementById('editor-group').value;
  const parsedFolderId = Number.parseInt(folderVal, 10);
  const parsedGroupId = Number.parseInt(groupVal, 10);
  const data = {
    name: document.getElementById('editor-profile-name').value,
    folder_id: Number.isFinite(parsedFolderId) ? parsedFolderId : null,
    group_id: Number.isFinite(parsedGroupId) ? parsedGroupId : null,
    start_page: document.getElementById('editor-start-page').value,
    warmup_url: document.getElementById('editor-warmup-url')?.value || '',
    notes: document.getElementById('profile-notes').value,
    // proxy_id is intentionally excluded — proxy is saved only via the dedicated Save button
    tags: parseTagsInput(document.getElementById('editor-tags')?.value || ''),
    created_by: (document.getElementById('editor-created-by')?.value || '').trim()
  };

  const cookiesText = document.getElementById('cookies-textarea').value;
  const importExpired = Boolean(document.getElementById('editor-import-expired')?.checked);
  if (cookiesText) {
    const parsedCookies = parseCookiesInput(cookiesText, { importExpired });
    if (!parsedCookies.ok) {
      throw new Error(parsedCookies.error || 'Invalid cookies JSON');
    }
    data.cookies = parsedCookies.cookies;
  } else {
    data.cookies = [];
  }

  // Merge fingerprint fields from UI into current fingerprint
  const currentProfile = profiles.find((p) => p.id === selectedProfileId);
  let fp = {};
  try { fp = JSON.parse(currentProfile?.fingerprint || '{}'); } catch { fp = {}; }

  const canvasMode = document.getElementById('editor-canvas-mode')?.value;
  const audioMode = document.getElementById('editor-audio-mode')?.value;
  const fontsMode = document.getElementById('editor-fonts-mode')?.value;
  const webrtcMode = document.getElementById('editor-webrtc-mode')?.value;
  const mediaMode = document.getElementById('editor-media-mode')?.value;
  const geoMode = document.getElementById('editor-geo-mode')?.value;
  const startAction = document.getElementById('editor-start-action')?.value;
  const cpuCores = Number(document.getElementById('editor-cpu-cores')?.value);
  const memoryGb = Number(document.getElementById('editor-memory-gb')?.value);
  const screenW = Number(document.getElementById('editor-screen-w')?.value);
  const screenH = Number(document.getElementById('editor-screen-h')?.value);
  const language = document.getElementById('editor-language')?.value;
  const timezone = document.getElementById('editor-timezone')?.value;

  if (canvasMode) fp = { ...fp, canvas: { ...fp.canvas, mode: canvasMode } };
  if (audioMode) fp = { ...fp, audio: { ...fp.audio, mode: audioMode } };
  // The fonts mode lives beside the list: spreading the list into an object with
  // a mode key broke the injected fonts.check() (it calls fp.fonts.some).
  if (fontsMode) fp = { ...fp, fonts: fontListOf(fp.fonts), fontsMode };
  if (webrtcMode) fp = { ...fp, webrtc: { ...fp.webrtc, mode: webrtcMode } };
  if (mediaMode) fp = { ...fp, mediaDevices: { ...fp.mediaDevices, mode: mediaMode } };
  if (geoMode) {
    const geoLat = parseFloat(document.getElementById('editor-geo-lat')?.value);
    const geoLon = parseFloat(document.getElementById('editor-geo-lon')?.value);
    fp = {
      ...fp,
      geo: {
        ...fp.geo,
        mode: geoMode,
        ...(geoMode === 'manual' && Number.isFinite(geoLat) && Number.isFinite(geoLon)
          ? { latitude: geoLat, longitude: geoLon }
          : {}),
      },
    };
  }
  if (startAction) fp = { ...fp, startAction };
  if (Number.isFinite(cpuCores) && cpuCores > 0) fp = { ...fp, hardware: { ...fp.hardware, cpuCores } };
  if (Number.isFinite(memoryGb) && memoryGb > 0) fp = { ...fp, hardware: { ...fp.hardware, memoryGb } };
  if (Number.isFinite(screenW) && screenW > 0) fp = { ...fp, screen: { ...fp.screen, width: screenW } };
  if (Number.isFinite(screenH) && screenH > 0) fp = { ...fp, screen: { ...fp.screen, height: screenH } };
  if (language) fp = { ...fp, locale: { ...fp.locale, language } };
  if (timezone) fp = { ...fp, locale: { ...fp.locale, timezone } };

  // UA / WebGL overrides from Advanced tab
  const customUA = document.getElementById('editor-useragent')?.value?.trim();
  const webglVendor = document.getElementById('editor-webgl-vendor')?.value?.trim();
  const webglRenderer = document.getElementById('editor-webgl-renderer')?.value?.trim();
  if (customUA) fp = { ...fp, userAgent: customUA };
  if (webglVendor) fp = { ...fp, webgl: { ...fp.webgl, vendor: webglVendor } };
  if (webglRenderer) fp = { ...fp, webgl: { ...fp.webgl, renderer: webglRenderer } };

  data.fingerprint = JSON.stringify(fp);
  return data;
}

function applyUpdatedProfileInMemory(updatedProfile) {
  if (!updatedProfile?.id) return;
  profiles = profiles.map((profile) => (profile.id === updatedProfile.id ? updatedProfile : profile));
  const currentSearch = document.getElementById('search-input')?.value || '';
  renderProfilesList(currentSearch);
  if (selectedProfileId === updatedProfile.id) {
    let fp = {};
    try {
      fp = JSON.parse(updatedProfile.fingerprint || '{}');
    } catch {
      fp = {};
    }
    renderProfileInfo(updatedProfile, fp);
  }
}

async function persistSelectedProfile(options = {}) {
  if (!selectedProfileId) return;
  if (autoSaveInFlight) {
    autoSaveQueued = true;
    return;
  }

  autoSaveInFlight = true;
  try {
    const data = collectProfileEditorData();
    const updated = await window.api.updateProfile(selectedProfileId, data);
    applyUpdatedProfileInMemory(updated);
    if (!options.silentSuccess && !options.isAuto) {
      showToast('Profile saved', 'success');
    }
  } catch (err) {
    if (isLoginRequiredError(err)) {
      showLoginModal();
      showToast('Session expired. Login again and retry.', 'error');
      return;
    }
    const message = err?.message || String(err || 'Unknown error');
    if (message.toLowerCase().includes('profile not found')) {
      selectedProfileId = null;
      clearAutoSaveTimer();
      hideEditor();
      await loadData();
      renderProfilesList(document.getElementById('search-input')?.value || '');
      showToast('Profile no longer exists. List refreshed.', 'error');
      return;
    }
    showToast(`Failed to save profile: ${message}`, 'error');
    if (!options.isAuto) throw err;
  } finally {
    autoSaveInFlight = false;
    if (autoSaveQueued) {
      autoSaveQueued = false;
      scheduleAutoSave(150);
    }
  }
}

async function createNewProfile() {
  try {
    const platformDefaults = {
      instagram: { start_page: 'https://www.instagram.com' },
      linkedin:  { start_page: 'https://www.linkedin.com' },
      facebook:  { start_page: 'https://www.facebook.com' },
    };
    const defaults = platformDefaults[activePlatformTab] || {};

    const profile = await window.api.createProfile({
      name: `Profile ${profiles.length + 1}`,
      start_page: defaults.start_page,
      tags: defaults.tags || []
    });
    await loadData();
    renderProfilesList();
    selectProfile(profile.id);
    showToast('Profile created', 'success');
  } catch (err) {
    if (isLoginRequiredError(err)) {
      showLoginModal();
      showToast('Session expired. Login again and retry.', 'error');
      return;
    }
    const message = err?.message || 'Failed to create profile';
    showToast(message, 'error');
  }
}

async function saveProfile() {
  if (!selectedProfileId) return;
  
  try {
    await persistSelectedProfile({ silentSuccess: false });
  } catch (err) {
    if (isLoginRequiredError(err)) {
      showLoginModal();
      showToast('Session expired. Login again and retry.', 'error');
      return;
    }
    const message = err?.message || String(err || 'Unknown error');
    showToast(`Failed to save profile: ${message}`, 'error');
  }
}

async function deleteProfile(id) {
  try {
    if (selectedProfileId === id) clearAutoSaveTimer();
    const result = await window.api.deleteProfile(id);
    if (!result?.success) {
      showToast(result?.error || 'Failed to delete profile', 'error');
      return;
    }
    if (selectedProfileId === id) {
      selectedProfileId = null;
      hideEditor();
    }
    await loadData();
    renderProfilesList();
    showToast('Profile deleted', 'success');
  } catch (err) {
    if (isLoginRequiredError(err)) {
      showLoginModal();
      showToast('Session expired. Login again and retry.', 'error');
      return;
    }
    const message = err?.message || 'Failed to delete profile';
    showToast(message, 'error');
  }
}

function confirmDeleteProfile(id) {
  const profile = profiles.find((p) => p.id === id);
  const isRunning = runningProfiles.has(id);
  const name = profile?.name || `Profile ${id}`;
  const warn = isRunning
    ? `Profile "${name}" is running and will be stopped. Delete permanently?`
    : `Delete profile "${name}" permanently?`;
  if (!window.confirm(warn)) return;
  void deleteProfile(id);
}

async function syncProfileLocaleFromProxy(profileId, options = {}) {
  try {
    const result = await window.api.syncProfileLocaleFromProxy(profileId);
    if (!result?.success) return result;
    if (!options.silentSuccess) {
      const c = result?.proxy?.countryCode || '';
      const l = result?.proxy?.language || '';
      const f = result?.proxy?.flag || '';
      showToast(`Locale synced from proxy: ${f} ${c} ${l}`.trim(), 'success');
    }
    return result;
  } catch (err) {
    return { success: false, error: err.message || 'Locale sync failed' };
  }
}

// ===== FB CONNECT =====
// Блок «Facebook» у редакторі профілю (Platform = Facebook): Connect — вставлений токен іде
// на платформу; Connect via Facebook login — вікно згоди Meta в запущеному профілі. Токен тримає
// платформа, в Anty він не лишається. Значок «f» у рядку — підключений профіль.
const FB_POLL_EVERY_MS = 3000;
const FB_POLL_FOR_MS = 5 * 60 * 1000;
const fbPolling = new Set();

function setFbState(id, state) {
  fbStates.set(id, state);
  renderProfilesList(document.getElementById('search-input')?.value || '');
  renderFbBlock();
}

function renderFbBlock() {
  const block = document.getElementById('fb-connect-block');
  if (!block) return;
  const isFacebook = document.getElementById('editor-platform')?.value === 'facebook';
  block.hidden = !(isFacebook && selectedProfileId);
  if (block.hidden) return;
  const statusEl = document.getElementById('fb-connect-status');
  const s = fbStates.get(selectedProfileId);
  const accounts = s ? `${s.adAccounts} ad account${s.adAccounts === 1 ? '' : 's'}` : '';
  let text = 'Not connected';
  let cls = '';
  if (fbPolling.has(selectedProfileId) || s?.kind === 'waiting') { text = 'Waiting for Facebook…'; cls = 'wait'; }
  else if (s?.kind === 'connected') { text = `Connected${s.fbUserName ? ' · ' + s.fbUserName : ''} · ${accounts}`; cls = 'ok'; }
  else if (s?.kind === 'expiring') { text = `Ends ${new Date(s.expiresAt).toLocaleDateString()} — reconnect`; cls = 'warn'; }
  else if (s?.kind === 'expired') { text = 'Access ended — reconnect'; cls = 'warn'; }
  else if (s?.kind === 'error' || s?.kind === 'unsynced') { text = s.text || 'Error'; cls = 'err'; }
  statusEl.textContent = text;
  statusEl.className = `fb-connect-status ${cls}`;
  // Поле показує токен, яким профіль підключено; те, що людина саме вписує, не чіпаємо.
  const tokenEl = document.getElementById('fb-token-input');
  if (tokenEl && document.activeElement !== tokenEl && tokenEl.dataset.shown !== `${selectedProfileId}:${s?.accessToken || ''}`) {
    tokenEl.value = s?.accessToken || '';
    tokenEl.dataset.shown = `${selectedProfileId}:${s?.accessToken || ''}`;
  }
}

// Connect = вікно згоди Meta в профілі. Лише якщо в поле вставили інший токен, ніж той, яким
// профіль уже підключено, Connect підключає саме цей токен.
async function onFbConnectClick() {
  const id = selectedProfileId;
  if (!id) return;
  const typed = (document.getElementById('fb-token-input')?.value || '').trim();
  const current = fbStates.get(id)?.accessToken || '';
  if (typed && typed !== current) return connectFacebookToken();
  const button = document.getElementById('btn-fb-connect');
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = 'Connecting…';
  try {
    await connectFacebook(id);
  } finally {
    button.disabled = false;
    button.textContent = 'Connect';
  }
}

async function connectFacebookToken() {
  const id = selectedProfileId;
  if (!id) return;
  const tokenEl = document.getElementById('fb-token-input');
  const accountEl = document.getElementById('fb-adaccount-input');
  const button = document.getElementById('btn-fb-connect');
  button.disabled = true;
  button.textContent = 'Connecting…';
  try {
    const result = await window.api.fbConnectToken(id, { accessToken: tokenEl.value, adAccountId: accountEl.value });
    if (result?.success) {
      setFbState(id, result.state);
      const st = result.state || {};
      showToast(`Facebook connected${st.fbUserName ? ': ' + st.fbUserName : ''} · ${st.adAccounts || 0} ad account${st.adAccounts === 1 ? '' : 's'}`, 'success');
    } else {
      showToast(result?.state?.text || 'Could not connect Facebook', 'error');
      if (result?.state?.kind === 'error' || result?.state?.kind === 'unsynced') setFbState(id, result.state);
    }
  } catch (err) {
    showToast(err.message === 'LOGIN_REQUIRED' ? 'Sign in to BlackAffiliate first.' : err.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Connect';
  }
}

async function connectFacebook(id) {
  if (fbPolling.has(id)) {
    showToast('Waiting for you to confirm access in the Facebook window.', 'info');
    return;
  }
  const profile = profiles.find((p) => p.id === id);
  if (profile?.status === 'running' && !runningProfiles.has(id)) {
    showToast('This profile is running on another device.', 'error');
    return;
  }
  if (!runningProfiles.has(id)) {
    await launchProfile(id);
    if (!runningProfiles.has(id)) return; // запуск скасували або він не вдався — тост уже був
  }
  let result;
  try {
    result = await window.api.fbConnect(id);
  } catch (err) {
    showToast(err.message === 'LOGIN_REQUIRED' ? 'Sign in to BlackAffiliate first.' : err.message, 'error');
    return;
  }
  if (!result?.success) {
    showToast(result?.state?.text || 'Could not start Facebook connection', 'error');
    return;
  }
  showToast('Confirm access in the Facebook window that just opened.', 'info');
  setFbState(id, result.state);
  pollFacebook(id);
}

function pollFacebook(id) {
  fbPolling.add(id);
  const until = Date.now() + FB_POLL_FOR_MS;
  const tick = async () => {
    let state = null;
    try { state = await window.api.fbStatus(id); } catch (_) {}
    if (state && (state.kind === 'connected' || state.kind === 'expiring')) {
      fbPolling.delete(id);
      setFbState(id, state);
      showToast(`Facebook connected${state.fbUserName ? ': ' + state.fbUserName : ''} · ${state.adAccounts} ad account${state.adAccounts === 1 ? '' : 's'}`, 'success');
      return;
    }
    if (Date.now() > until) {
      fbPolling.delete(id);
      if (state) setFbState(id, state);
      else fbStates.delete(id);
      showToast('Facebook connection was not confirmed. Try again.', 'error');
      return;
    }
    setTimeout(tick, FB_POLL_EVERY_MS);
  };
  setTimeout(tick, FB_POLL_EVERY_MS);
}

// Тихо: значок у вибраного профілю, без тостів — платформа може бути недоступна.
async function refreshFacebookState(id) {
  if (fbPolling.has(id)) return;
  try {
    const state = await window.api.fbStatus(id);
    if (state && ['connected', 'expiring', 'expired'].includes(state.kind)) setFbState(id, state);
    else if (fbStates.has(id)) { fbStates.delete(id); renderProfilesList(document.getElementById('search-input')?.value || ''); renderFbBlock(); }
  } catch (_) {}
}

// ===== PROFILE LAUNCH =====
async function launchProfile(id) {
  if (pendingProfiles.has(id) || runningProfiles.has(id)) return;

  // Fresh profile — show warmup configuration dialog first
  const profile = profiles.find((p) => p.id === id);
  if (profile && !profile.warmup_completed) {
    const decision = await openWarmupDialog(id);
    if (decision === 'cancel') return;
    // 'skip' or 'configured' — both proceed to actual launch
  }

  pendingProfiles.add(id);
  renderProfilesList(document.getElementById('search-input')?.value || '');
  try {
    const result = await window.api.launchProfile(id);
    if (result.success) {
      showToast('Profile launched', 'success');
      // Pull the fresh row so the just-set last_launched_at lands in the in-memory
      // list — otherwise the launched profile keeps showing "never" and stays where
      // it was until a full reload, instead of jumping to the top of the sort.
      try {
        const fresh = await window.api.getProfile(id);
        if (fresh) {
          const idx = profiles.findIndex((p) => p.id === id);
          if (idx !== -1) profiles[idx] = fresh;
        }
      } catch (_) {}
    } else {
      showToast(result.error || 'Launch failed', 'error');
    }
  } catch (err) {
    showToast('Failed to launch: ' + err.message, 'error');
  } finally {
    pendingProfiles.delete(id);
    renderProfilesList(document.getElementById('search-input')?.value || '');
  }
}

// Open a profile in a no-CDP Chrome window (address bar included) for sites that
// block the automated browser. The normal green launch cannot reach these — Google
// sign-in rejects it and Cloudflare sites (blackhatworld) loop the challenge — and
// no fingerprint or cookie works around it, so this is the only path in.
async function openNoAutomation(id) {
  if (pendingProfiles.has(id) || runningProfiles.has(id)) {
    showToast('Stop the profile first, then open it without automation.', 'error');
    return;
  }
  showToast('Opening a plain Chrome window (no automation). Use its address bar to browse.', 'info');
  try {
    const result = await window.api.manualLoginProfile(id, {});
    if (!result?.success) showToast(result?.error || 'Could not open the window', 'error');
  } catch (err) {
    showToast('Failed: ' + err.message, 'error');
  }
}

// ===== WARMUP DIALOG =====
let warmupSitesCache = null;
let warmupDefaultCfgCache = null;

async function openWarmupDialog(profileId) {
  const modal = document.getElementById('warmup-modal');
  if (!modal) return 'skip';

  // Load data once
  if (!warmupSitesCache) warmupSitesCache = await window.api.getWarmupSites();
  if (!warmupDefaultCfgCache) warmupDefaultCfgCache = await window.api.getWarmupDefaultConfig();

  const sitesCount     = document.getElementById('warmup-sites-count');
  const sitesCountV    = document.getElementById('warmup-sites-count-value');
  const secsPer        = document.getElementById('warmup-seconds-per-site');
  const secsPerV       = document.getElementById('warmup-seconds-per-site-value');
  const scrollCb       = document.getElementById('warmup-simulate-scroll');
  const randomCb       = document.getElementById('warmup-randomize-order');
  const randomSitesCb  = document.getElementById('warmup-randomize-sites');
  const grid           = document.getElementById('warmup-sites-grid');
  const sitesSection   = document.querySelector('.warmup-sites-section');
  const summary        = document.getElementById('warmup-summary');

  // Apply defaults
  sitesCount.value = warmupDefaultCfgCache.sitesCount;
  sitesCountV.textContent = warmupDefaultCfgCache.sitesCount;
  secsPer.value = warmupDefaultCfgCache.secondsPerSite;
  secsPerV.textContent = warmupDefaultCfgCache.secondsPerSite + 's';
  scrollCb.checked = warmupDefaultCfgCache.simulateScroll !== false;
  randomCb.checked = warmupDefaultCfgCache.randomizeOrder !== false;
  randomSitesCb.checked = warmupDefaultCfgCache.randomizeSites !== false;

  // Render sites
  const selectedSet = new Set(warmupDefaultCfgCache.sites);
  grid.innerHTML = warmupSitesCache.map((s, i) => `
    <label class="warmup-site-item">
      <input type="checkbox" data-url="${s.url}" ${selectedSet.has(s.url) ? 'checked' : ''} />
      <span>${s.label}</span>
      <span class="cat">${s.category}</span>
    </label>
  `).join('');

  const updateSummary = () => {
    const count = Math.min(parseInt(sitesCount.value, 10), grid.querySelectorAll('input:checked').length);
    const total = count * parseInt(secsPer.value, 10);
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    summary.textContent = mins > 0
      ? `≈ ${mins} min ${secs ? secs + ' sec' : ''} total warmup`
      : `≈ ${secs} sec total warmup`;
  };

  const updateGridDisabled = () => {
    const disabled = randomSitesCb.checked;
    grid.querySelectorAll('input[type=checkbox]').forEach((c) => { c.disabled = disabled; });
    document.getElementById('warmup-select-recommended').disabled = disabled;
    document.getElementById('warmup-select-all').disabled = disabled;
    document.getElementById('warmup-select-none').disabled = disabled;
    if (disabled) {
      sitesSection.style.opacity = '0.5';
      sitesSection.style.pointerEvents = 'none';
    } else {
      sitesSection.style.opacity = '1';
      sitesSection.style.pointerEvents = 'auto';
    }
  };

  sitesCount.oninput = () => { sitesCountV.textContent = sitesCount.value; updateSummary(); };
  secsPer.oninput = () => { secsPerV.textContent = secsPer.value + 's'; updateSummary(); };
  grid.oninput = updateSummary;
  randomSitesCb.onchange = updateGridDisabled;
  updateSummary();
  updateGridDisabled();

  // Select helpers
  document.getElementById('warmup-select-recommended').onclick = () => {
    const recUrls = new Set(warmupSitesCache.filter((s) => s.recommended).map((s) => s.url));
    grid.querySelectorAll('input[type=checkbox]').forEach((c) => { c.checked = recUrls.has(c.dataset.url); });
    updateSummary();
  };
  document.getElementById('warmup-select-all').onclick = () => {
    grid.querySelectorAll('input[type=checkbox]').forEach((c) => { c.checked = true; });
    updateSummary();
  };
  document.getElementById('warmup-select-none').onclick = () => {
    grid.querySelectorAll('input[type=checkbox]').forEach((c) => { c.checked = false; });
    updateSummary();
  };

  // Show modal
  modal.classList.remove('hidden');

  return new Promise((resolve) => {
    const close = (result) => {
      modal.classList.add('hidden');
      document.getElementById('warmup-start').onclick = null;
      document.getElementById('warmup-skip').onclick = null;
      document.getElementById('warmup-close').onclick = null;
      resolve(result);
    };

    document.getElementById('warmup-close').onclick = () => close('cancel');
    document.getElementById('warmup-skip').onclick = async () => {
      await window.api.skipWarmup(profileId);
      // Refresh local profile cache
      const fresh = await window.api.getProfile(profileId);
      if (fresh) {
        const idx = profiles.findIndex((p) => p.id === profileId);
        if (idx >= 0) profiles[idx] = fresh;
      }
      close('skip');
    };
    document.getElementById('warmup-start').onclick = async () => {
      const selectedUrls = Array.from(grid.querySelectorAll('input:checked')).map((c) => c.dataset.url);
      if (selectedUrls.length === 0) {
        showToast('Select at least one website or click "Skip"', 'error');
        return;
      }
      const cfg = {
        enabled: true,
        sitesCount: parseInt(sitesCount.value, 10),
        secondsPerSite: parseInt(secsPer.value, 10),
        simulateScroll: scrollCb.checked,
        randomizeOrder: randomCb.checked,
        randomizeSites: randomSitesCb.checked,
        sites: selectedUrls,
      };
      await window.api.saveWarmupConfig(profileId, cfg);
      const fresh = await window.api.getProfile(profileId);
      if (fresh) {
        const idx = profiles.findIndex((p) => p.id === profileId);
        if (idx >= 0) profiles[idx] = fresh;
      }
      close('configured');
    };
  });
}

// Wire up warmup progress events (runs once on startup)
function bindWarmupEvents() {
  if (!window.api.onWarmupStatus) return;
  const progressModal = document.getElementById('warmup-progress-modal');
  const fill   = document.getElementById('warmup-progress-fill');
  const status = document.getElementById('warmup-progress-status');
  const title  = document.getElementById('warmup-progress-title');

  window.api.onWarmupStatus(({ status: s }) => {
    if (!progressModal) return;
    if (s === 'started') {
      fill.style.width = '0%';
      status.textContent = 'Preparing...';
      title.textContent = 'Warming up profile...';
      progressModal.classList.remove('hidden');
    } else if (s === 'finished') {
      fill.style.width = '100%';
      status.textContent = 'Done - opening profile';
      setTimeout(() => progressModal.classList.add('hidden'), 800);
    }
  });

window.api.onWarmupProgress(({ index, total, url, status: itemStatus }) => {
    if (!fill || !status) return;
    const pct = (index - 1 + (itemStatus === 'done' ? 1 : 0.3)) / total * 100;
    fill.style.width = pct + '%';
    try {
      const host = new URL(url).hostname.replace(/^www\./, '');
      status.textContent = `${index}/${total} — ${host}`;
    } catch {
      status.textContent = `${index}/${total}`;
    }
});

window.api.onAccessChallenge(({ provider }) => {
  showToast(`${provider}: потрібна ручна перевірка у відкритій вкладці`, 'error');
});
}
bindWarmupEvents();

async function stopProfile(id) {
  if (pendingProfiles.has(id)) return;
  pendingProfiles.add(id);
  renderProfilesList(document.getElementById('search-input')?.value || '');
  try {
    const result = await window.api.stopProfile(id);
    if (result.success) {
      showToast('Profile stopped', 'success');
    } else {
      showToast(result.error || 'Stop failed', 'error');
    }
  } catch (err) {
    showToast('Failed to stop: ' + err.message, 'error');
  } finally {
    pendingProfiles.delete(id);
    renderProfilesList(document.getElementById('search-input')?.value || '');
  }
}

async function forceStopProfile(id) {
  const profile = profiles.find((p) => p.id === id);
  // Name the person first (running_by, filled by the platform); the computer only as a fallback.
  const who = profile?.running_by || profile?.running_on;
  const name = profile?.name || id;
  const question = who
    ? tr('Force stop profile "{0}" — in use by "{1}"?', name, who)
    : tr('Force stop profile "{0}" on another device?', name);
  if (!window.confirm(`${question}\n\n${tr('Use this only if the other machine crashed or is offline.')}`)) return;
  if (pendingProfiles.has(id)) return;
  pendingProfiles.add(id);
  renderProfilesList(document.getElementById('search-input')?.value || '');
  try {
    const result = await window.api.stopProfile(id);
    if (result.success) {
      showToast('Profile force-stopped', 'success');
    } else {
      showToast(result.error || 'Force stop failed', 'error');
    }
  } catch (err) {
    showToast('Failed to force stop: ' + err.message, 'error');
  } finally {
    pendingProfiles.delete(id);
    renderProfilesList(document.getElementById('search-input')?.value || '');
  }
}

// ===== GEO HELPERS =====
function toggleGeoManualFields(mode) {
  const fields = document.getElementById('geo-manual-fields');
  if (!fields) return;
  if (mode === 'manual') {
    fields.classList.remove('hidden');
  } else {
    fields.classList.add('hidden');
  }
}

// ===== COOKIES FILE READER =====
function readCookiesFile(file) {
  if (!file) return;
  const isJson = file.name.endsWith('.json') || file.name.endsWith('.txt') || file.type === 'application/json' || file.type === 'text/plain';
  if (!isJson && file.size > 5 * 1024 * 1024) {
    showToast('File too large or unsupported format', 'error');
    return;
  }
  const reader = new FileReader();
  reader.onload = (e) => {
    const text = e.target.result;
    const textarea = document.getElementById('cookies-textarea');
    const content = document.querySelector('.cookies-dropzone-content');
    if (!textarea) return;
    textarea.value = text;
    textarea.style.display = 'block';
    if (content) content.style.display = 'none';
    // Validate immediately
    const importExpired = Boolean(document.getElementById('editor-import-expired')?.checked);
    const result = parseCookiesInput(text, { importExpired });
    if (!result.ok) {
      showToast('Invalid cookies file: ' + result.error, 'error');
    } else {
      showToast(`${result.cookies.length} cookie${result.cookies.length !== 1 ? 's' : ''} loaded from file`, 'success');
      scheduleAutoSave(300);
    }
  };
  reader.onerror = () => showToast('Failed to read file', 'error');
  reader.readAsText(file);
}

// ===== PROXY PARSING =====
// Handles both formats:
//   user:pass@host:port  (standard URL format, with or without protocol prefix)
//   host:port:user:pass  (legacy format)
function parseProxyInput(str, typeOverride) {
  if (!str) return null;
  let type = typeOverride || 'http';
  let rest = str.trim();

  const spacedTypeMatch = rest.match(/^(https?|socks[45]?)\s+(.+)/i);
  if (spacedTypeMatch) {
    type = spacedTypeMatch[1].toLowerCase();
    rest = spacedTypeMatch[2].trim();
  }

  const protoMatch = rest.match(/^(https?|socks[45]?):\/\/(.+)/i);
  if (protoMatch) {
    type = protoMatch[1].toLowerCase();
    rest = protoMatch[2];
  }

  // host;port;user;pass (так видає proxy-seller) — до гілки з «@»: у паролі він буває,
  // і тоді рядок помилково розбирався б як user:pass@host:port.
  const semi = rest.split(';').map((x) => x.trim());
  if (semi.length >= 4 && /^\d+$/.test(semi[1])) {
    return { type, host: semi[0], port: parseInt(semi[1]) || 0, username: semi[2], password: semi.slice(3).join(';') };
  }

  const atIdx = rest.indexOf('@');
  if (atIdx !== -1) {
    const creds = rest.slice(0, atIdx).split(':');
    const hp = rest.slice(atIdx + 1).split(':');
    return { type, host: hp[0] || '', port: parseInt(hp[1]) || 0, username: creds[0] || '', password: creds[1] || '' };
  }

  const parts = rest.split(':');
  return { type, host: parts[0] || '', port: parseInt(parts[1]) || 0, username: parts[2] || '', password: parts[3] || '' };
}

// ===== CLIPBOARD HELPERS =====
async function importProxyFromClipboard() {
  try {
    const text = await navigator.clipboard.readText();
    const trimmed = (text || '').trim();
    if (!trimmed) {
      showToast('Clipboard is empty', 'error');
      return;
    }
    document.getElementById('editor-proxy-value').value = trimmed;
    scheduleProxySave(0);
  } catch (err) {
    showToast('Could not read clipboard: ' + (err.message || 'permission denied'), 'error');
  }
}

async function copyProfileName() {
  const name = document.getElementById('editor-profile-name')?.value;
  if (!name) return;
  try {
    await navigator.clipboard.writeText(name);
    showToast('Profile name copied', 'success');
  } catch (err) {
    showToast('Could not copy: ' + err.message, 'error');
  }
}

async function copyProfileInfo() {
  if (!selectedProfileId) return;
  const profile = profiles.find((p) => p.id === selectedProfileId);
  if (!profile) return;
  let fp = {};
  try { fp = JSON.parse(profile.fingerprint || '{}'); } catch { fp = {}; }

  const lines = [
    `Profile: ${profile.name}`,
    `OS: ${fp.osName || '—'}`,
    `Browser: ${fp.browserName || '—'} ${fp.browserVersion || ''}`.trim(),
    `Language: ${fp.locale?.language || '—'}`,
    `Timezone: ${fp.locale?.timezone || '—'}`,
    `Screen: ${fp.screen?.width || '?'}×${fp.screen?.height || '?'}`,
    `CPU: ${fp.hardware?.cpuCores || '—'} cores`,
    `Memory: ${fp.hardware?.memoryGb || '—'} GB`,
    `WebRTC: ${fp.webrtc?.mode || 'disabled'}`,
    `Canvas: ${fp.canvas?.mode || 'noise'}`,
    `Audio: ${fp.audio?.mode || 'noise'}`,
    `Geolocation: ${fp.geo?.mode || 'auto'}`,
    `User-Agent: ${fp.userAgent || '—'}`,
  ].join('\n');

  try {
    await navigator.clipboard.writeText(lines);
    showToast('Profile info copied', 'success');
  } catch (err) {
    showToast('Could not copy: ' + err.message, 'error');
  }
}

// ===== SORT & FILTER =====
// Default matches the time shown on each row (last_launched_at), so the visible
// times read top-to-bottom in order. Sorting by modified_at while displaying
// last-launched made the column look unsorted ("never" rows above "just now").
let currentSortKey = 'last_launched_at';
let currentSortDir = 'desc';
let activeFilter = null;

const SORT_OPTIONS = [
  { key: 'last_launched_at', dir: 'desc', label: 'Last launched' },
  { key: 'modified_at', dir: 'desc', label: 'Last modified' },
  { key: 'created_at', dir: 'desc', label: 'Date created' },
  { key: 'name', dir: 'asc', label: 'Name A–Z' },
  { key: 'name', dir: 'desc', label: 'Name Z–A' },
];

const FILTER_OPTIONS = [
  { key: null, label: 'All profiles' },
  { key: 'running', label: 'Running' },
  { key: 'has_proxy', label: 'With proxy' },
  { key: 'no_proxy', label: 'Without proxy' },
];

// Per-teammate filters live in the same single-string filter slot as the built-in
// ones, under a prefix, so the whole selection still saves and restores as one value.
const OWNER_FILTER_PREFIX = 'owner:';

function ownerFilterKey(name) {
  return `${OWNER_FILTER_PREFIX}${name}`;
}

function ownerFromFilterKey(key) {
  return typeof key === 'string' && key.startsWith(OWNER_FILTER_PREFIX)
    ? key.slice(OWNER_FILTER_PREFIX.length)
    : null;
}

function profileOwner(profile) {
  return String(profile?.created_by || '').trim();
}

/** Everyone who owns at least one profile, most profiles first, then A–Z. */
function getOwnerFilterOptions() {
  const counts = new Map();
  for (const profile of profiles) {
    const owner = profileOwner(profile);
    if (!owner) continue;
    counts.set(owner, (counts.get(owner) || 0) + 1);
  }

  // A filter can outlive the last profile it matched (the teammate's profiles were
  // deleted, or a sync has not landed yet). Keep showing it at zero so the active
  // choice stays visible and clearable instead of silently vanishing.
  const active = ownerFromFilterKey(activeFilter);
  if (active && !counts.has(active)) counts.set(active, 0);

  return [...counts.entries()]
    .map(([name, count]) => ({ key: ownerFilterKey(name), label: name, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

function loadStoredProfileFilter() {
  try {
    const stored = localStorage.getItem(PROFILE_FILTER_STORAGE_KEY);
    if (!stored) return null;
    if (stored.startsWith(OWNER_FILTER_PREFIX)) return stored.length > OWNER_FILTER_PREFIX.length ? stored : null;
    return FILTER_OPTIONS.some((opt) => opt.key === stored) ? stored : null;
  } catch {
    return null;
  }
}

function saveStoredProfileFilter(value) {
  try {
    if (value === null) localStorage.removeItem(PROFILE_FILTER_STORAGE_KEY);
    else localStorage.setItem(PROFILE_FILTER_STORAGE_KEY, String(value));
  } catch {
    // Ignore storage errors
  }
}

function setActiveFilter(key) {
  activeFilter = key ?? null;
  saveStoredProfileFilter(activeFilter);
  updateFilterBtnState();
  renderProfilesList(document.getElementById('search-input')?.value || '');
}

function closeAllMenus() {
  document.getElementById('sort-menu')?.remove();
  document.getElementById('filter-menu')?.remove();
}

function toggleSortMenu() {
  if (document.getElementById('sort-menu')) { closeAllMenus(); return; }
  closeAllMenus();
  const btn = document.getElementById('btn-sort');
  const menu = document.createElement('div');
  menu.id = 'sort-menu';
  menu.className = 'dropdown-menu';
  menu.innerHTML = SORT_OPTIONS.map((opt, i) => {
    const isActive = opt.key === currentSortKey && opt.dir === currentSortDir;
    return `<button class="dropdown-item${isActive ? ' active' : ''}" data-sort-idx="${i}">${isActive ? '✓ ' : ''}${opt.label}</button>`;
  }).join('');
  menu.querySelectorAll('.dropdown-item').forEach((item) => {
    item.addEventListener('click', () => {
      const opt = SORT_OPTIONS[Number(item.dataset.sortIdx)];
      currentSortKey = opt.key;
      currentSortDir = opt.dir;
      closeAllMenus();
      renderProfilesList(document.getElementById('search-input')?.value || '');
    });
  });
  positionMenuUnderBtn(menu, btn);
  document.addEventListener('click', closeAllMenus, { once: true, capture: true });
}

function toggleFilterMenu() {
  if (document.getElementById('filter-menu')) { closeAllMenus(); return; }
  closeAllMenus();
  const btn = document.getElementById('btn-filter');
  const menu = document.createElement('div');
  menu.id = 'filter-menu';
  menu.className = 'dropdown-menu';

  const renderItem = (opt) => {
    const isActive = opt.key === activeFilter;
    const count = typeof opt.count === 'number'
      ? `<span class="dropdown-count">${opt.count}</span>`
      : '';
    return `<button class="dropdown-item${isActive ? ' active' : ''}" data-filter-key="${escapeHtml(String(opt.key ?? ''))}">`
      + `<span class="dropdown-label">${isActive ? '✓ ' : ''}${escapeHtml(opt.label)}</span>${count}</button>`;
  };

  const owners = getOwnerFilterOptions();
  menu.innerHTML = FILTER_OPTIONS.map(renderItem).join('')
    + (owners.length
      ? `<div class="dropdown-sep"></div><div class="dropdown-heading">Created by</div>${owners.map(renderItem).join('')}`
      : '');

  menu.querySelectorAll('.dropdown-item').forEach((item) => {
    item.addEventListener('click', () => {
      closeAllMenus();
      setActiveFilter(item.dataset.filterKey || null);
    });
  });
  positionMenuUnderBtn(menu, btn);
  document.addEventListener('click', closeAllMenus, { once: true, capture: true });
}

function updateFilterBtnState() {
  const btn = document.getElementById('btn-filter');
  if (!btn) return;
  btn.classList.toggle('active', activeFilter !== null);
}

function positionMenuUnderBtn(menu, btn) {
  const rect = btn.getBoundingClientRect();
  menu.style.position = 'fixed';
  menu.style.top = `${rect.bottom + 6}px`;
  menu.style.left = `${rect.left}px`;
  document.body.appendChild(menu);
}

// ===== PROXY =====
/*
 * Збереження проксі прив'язане до профілю й значення на момент введення:
 * scheduleProxySave запам'ятовує їх одразу, і навіть якщо людина перейшла на
 * інший профіль, поки йде запис, проксі лягає саме в той, де його вписали.
 */
let pendingProxySave = null; // { profileId, value, type, timer }
let proxySavesInFlight = 0;
const proxySaveChains = new Map(); // profileId → Promise: записи одного профілю по черзі

function scheduleProxySave(delayMs) {
  if (!selectedProfileId) return;
  const value = document.getElementById('editor-proxy-value').value.trim();
  const type = document.getElementById('editor-proxy-type').value;
  if (pendingProxySave) clearTimeout(pendingProxySave.timer);
  const job = { profileId: selectedProfileId, value, type, timer: null };
  job.timer = setTimeout(() => flushProxySave(), Math.max(0, delayMs));
  pendingProxySave = job;
}

/** Записати відкладене зараз (вихід з поля, перехід на інший профіль). */
function flushProxySave() {
  const job = pendingProxySave;
  if (!job) return;
  clearTimeout(job.timer);
  pendingProxySave = null;
  const prev = proxySaveChains.get(job.profileId) || Promise.resolve();
  const next = prev.then(() => saveProxy(job)).catch(() => {});
  proxySaveChains.set(job.profileId, next);
}

async function saveProxy({ profileId, value: proxyValue, type: typeOverride }) {
  if (!profileId) return;
  proxySavesInFlight += 1;
  try {
    const currentProfile = await window.api.getProfile(profileId);
    const existingProxyId = currentProfile?.proxy_id;

    // Empty field → remove proxy from profile
    if (!proxyValue) {
      if (existingProxyId) {
        await window.api.updateProfile(profileId, { proxy_id: null });
        await refreshAfterProxySave(profileId);
      }
      return;
    }

    const parsed = parseProxyInput(proxyValue, typeOverride);
    // Недописаний рядок мовчки чекає далі, без сповіщень.
    if (!parsed || !parsed.host || !parsed.port) return;

    const same = currentProfile && currentProfile.proxy_host === parsed.host
      && String(currentProfile.proxy_port || '') === String(parsed.port || '')
      && String(currentProfile.proxy_username || '') === String(parsed.username || '')
      && String(currentProfile.proxy_password || '') === String(parsed.password || '')
      && String(currentProfile.proxy_type || 'http') === String(parsed.type || 'http');
    if (same) return;

    const proxyData = {
      type: parsed.type,
      host: parsed.host,
      port: parsed.port,
      username: parsed.username,
      password: parsed.password,
      name: parsed.host,
      ip_change_link: '',
      // Результат перевірки належав старому проксі: інакше редактор показав би
      // його країну як «свіжу» ще 5 хвилин.
      last_check_status: '', last_check_ip: '', last_check_country: '', last_check_country_code: '',
      last_check_error: '', last_check_at: '',
    };

    const usageCount = existingProxyId && window.api.getProxyUsageCount
      ? await window.api.getProxyUsageCount(existingProxyId)
      : 0;

    if (existingProxyId && usageCount <= 1) {
      await window.api.updateProxy(existingProxyId, proxyData);
      const cached = proxiesCache.find((p) => p.id === existingProxyId);
      if (cached) Object.assign(cached, proxyData);
    } else {
      const proxy = await window.api.createProxy(proxyData);
      await window.api.updateProfile(profileId, { proxy_id: proxy.id });
    }
    await syncProfileLocaleFromProxy(profileId, { silentSuccess: true });
    await refreshAfterProxySave(profileId);
  } catch (err) {
    showToast('Failed to save proxy: ' + err.message, 'error');
  } finally {
    proxySavesInFlight -= 1;
  }
}

async function refreshAfterProxySave(profileId) {
  const refreshed = await window.api.getProfile(profileId);
  if (!refreshed) return;
  const index = profiles.findIndex((p) => p.id === profileId);
  if (index >= 0) profiles[index] = refreshed;
  renderProfilesList();
  // Редактор перемальовуємо лише якщо в ньому досі цей профіль і людина вже
  // не дописує інше значення.
  if (selectedProfileId === profileId && !pendingProxySave) loadProfileEditor(profileId);
}

const ICON_PROXY_CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="16" height="16"><path d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>`;

/**
 * Код країни з англійської назви ('Mexico' → 'MX'). Проксі, перевірені до 1.2.19,
 * мають у базі лише назву, без коду.
 */
let countryCodeByName = null;
function countryCodeFromName(name) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return '';
  if (!countryCodeByName) {
    countryCodeByName = new Map();
    try {
      const names = new Intl.DisplayNames(['en'], { type: 'region' });
      for (let a = 65; a <= 90; a += 1) {
        for (let b = 65; b <= 90; b += 1) {
          const code = String.fromCharCode(a, b);
          const label = names.of(code);
          // Перший код виграє: 'GB' раніше за зарезервований 'UK', 'RU' — за 'SU'.
          if (label && label !== code && !countryCodeByName.has(label.toLowerCase())) countryCodeByName.set(label.toLowerCase(), code);
        }
      }
    } catch (_) {}
  }
  return countryCodeByName.get(key) || '';
}

/** Список шрифтів масивом — і зі старого запису-обʼєкта {0: 'Arial', …, mode}. */
function fontListOf(fonts) {
  if (Array.isArray(fonts)) return fonts;
  if (!fonts || typeof fonts !== 'object') return [];
  return Object.keys(fonts).filter((k) => /^\d+$/.test(k)).sort((a, b) => a - b).map((k) => fonts[k]);
}

/** Прапор з коду країни: 'US' → 🇺🇸. */
function flagFromCountryCode(code) {
  const cc = String(code || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return '';
  return String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

/**
 * Кнопка перевірки проксі в редакторі показує результат: прапор і код країни,
 * «Failed» або просто «Check», поки проксі не перевіряли.
 */
function setProxyCheckState(state, info = {}) {
  const btn = document.getElementById('btn-check-proxy');
  if (!btn) return;
  btn.classList.remove('ok', 'fail', 'checking');
  btn.disabled = state === 'checking';
  if (state === 'checking') {
    btn.classList.add('checking');
    btn.innerHTML = '<span class="spinner"></span>';
    btn.title = tr('Check proxy');
  } else if (state === 'ok') {
    btn.classList.add('ok');
    const flag = flagFromCountryCode(info.countryCode);
    btn.innerHTML = `<span class="proxy-check-flag">${flag || '✓'}</span><span>${escapeHtml(info.countryCode || 'OK')}</span><span class="proxy-check-again">${ICON_PROXY_CHECK}</span>`;
    btn.title = [info.ip, info.country].filter(Boolean).join(' · ') + ' — ' + tr('Check again');
  } else if (state === 'fail') {
    btn.classList.add('fail');
    btn.innerHTML = `<span>${escapeHtml(tr('Failed'))}</span><span class="proxy-check-again">${ICON_PROXY_CHECK}</span>`;
    btn.title = (info.error || '') + ' — ' + tr('Check again');
  } else {
    btn.innerHTML = `${ICON_PROXY_CHECK}<span>${escapeHtml(tr('Check'))}</span>`;
    btn.title = tr('Check proxy');
  }
}

/** Останній результат перевірки проксі цього профілю — зі списку проксі. */
// Відкрив профіль — проксі перевіряється сам; результат молодший за 5 хвилин показується
// як є, бо редактор перемальовується після кожної синхронізації.
const PROXY_AUTO_CHECK_FRESH_MS = 5 * 60 * 1000;
let proxyCheckInFlight = null; // { profileId, value }: який проксі якого профілю зараз перевіряється

async function showStoredProxyCheck(profile) {
  if (proxyCheckInFlight && proxyCheckInFlight.profileId === profile?.id) { setProxyCheckState('checking'); return; }
  setProxyCheckState('idle');
  if (!profile?.proxy_id) return;
  let proxy = proxiesCache.find((p) => p.id === profile.proxy_id);
  if (!proxy) {
    try { proxiesCache = (await window.api.getProxies()) || []; } catch (_) { return; }
    proxy = proxiesCache.find((p) => p.id === profile.proxy_id);
  }
  if (!proxy || selectedProfileId !== profile.id) return;
  // Старий результат нічого не каже про проксі зараз — замість нього одразу нова перевірка.
  const checkedAt = proxy.last_check_at ? Date.parse(proxy.last_check_at.replace(' ', 'T') + 'Z') : 0;
  if (!(Date.now() - checkedAt < PROXY_AUTO_CHECK_FRESH_MS)) { void checkCurrentProxy({ silent: true }); return; }
  if (proxy.last_check_status === 'ok') {
    setProxyCheckState('ok', { countryCode: proxy.last_check_country_code || countryCodeFromName(proxy.last_check_country), country: proxy.last_check_country, ip: proxy.last_check_ip });
  } else if (proxy.last_check_status === 'fail') {
    setProxyCheckState('fail', { error: proxy.last_check_error });
  }
}

/** silent — автоперевірка при відкритті профілю: результат лише на кнопці, без тостів. */
async function checkCurrentProxy({ silent = false } = {}) {
  const proxyValue = document.getElementById('editor-proxy-value').value;
  if (!proxyValue) {
    if (!silent) showToast('Enter proxy value first', 'error');
    return;
  }

  const typeOverride = document.getElementById('editor-proxy-type').value;
  const proxyData = parseProxyInput(proxyValue, typeOverride);
  if (!proxyData || !proxyData.host) {
    if (!silent) showToast('Could not parse proxy — use host:port:user:pass or http://user:pass@host:port', 'error');
    return;
  }

  const profileId = selectedProfileId;
  const checkedValue = `${typeOverride}|${proxyValue.trim()}`;
  // Той самий проксі вже перевіряється — чекаємо його; інший — нова перевірка,
  // а результат старої відкинеться нижче.
  if (proxyCheckInFlight && proxyCheckInFlight.profileId === profileId && proxyCheckInFlight.value === checkedValue) return;
  const ticket = { profileId, value: checkedValue };
  proxyCheckInFlight = ticket;
  setProxyCheckState('checking');
  try {
    const result = await window.api.checkProxy(proxyData);
    if (proxyCheckInFlight !== ticket) return; // поки чекали, почалась перевірка новішого проксі
    if (selectedProfileId !== profileId) return;
    const nowValue = `${document.getElementById('editor-proxy-type').value}|${document.getElementById('editor-proxy-value').value.trim()}`;
    if (nowValue !== checkedValue) {
      // Поле вже інше: показувати країну старого проксі не можна — перевіряємо нове.
      proxyCheckInFlight = null;
      void checkCurrentProxy({ silent: true });
      return;
    }
    if (result.success) {
      setProxyCheckState('ok', { countryCode: result.countryCode, country: result.country, ip: result.ip });
    } else {
      setProxyCheckState('fail', { error: result.error });
      if (!silent) showToast(`Proxy check failed: ${result.error}`, 'error');
    }
    // Той самий проксі, що збережений у профілі, — результат іде і в список проксі.
    const profile = profiles.find((p) => p.id === profileId);
    if (profile?.proxy_id && profile.proxy_host === proxyData.host) {
      const patch = result.success
        ? { last_check_status: 'ok', last_check_ip: result.ip || '', last_check_country: result.country || '', last_check_country_code: result.countryCode || '', last_check_error: '', last_check_at: utcStamp() }
        : { last_check_status: 'fail', last_check_ip: '', last_check_country: '', last_check_country_code: '', last_check_error: result.error || 'Proxy check failed', last_check_at: utcStamp() };
      try {
        await window.api.updateProxy(profile.proxy_id, patch);
        const cached = proxiesCache.find((p) => p.id === profile.proxy_id);
        if (cached) Object.assign(cached, patch);
      } catch (_) {}
    }
  } catch (err) {
    if (proxyCheckInFlight === ticket && selectedProfileId === profileId) setProxyCheckState('fail', { error: err.message });
    if (!silent) showToast('Proxy check error: ' + err.message, 'error');
  } finally {
    if (proxyCheckInFlight === ticket) proxyCheckInFlight = null;
  }
}

// ===== RENDERING =====
// Без аргументу — те, що зараз у пошуку: десяток місць перемальовує список
// (вибір профілю, синхронізація, зміна статусу), і жодне не має скидати фільтр.
function renderProfilesList(searchTerm = document.getElementById('search-input')?.value || '') {
  const list = document.getElementById('profiles-list');
  const emptyState = document.getElementById('empty-state');
  const countEl = document.getElementById('search-count');
  
  let filtered = profiles;

  // Apply search
  if (searchTerm) {
    const term = searchTerm.toLowerCase();
    filtered = filtered.filter((p) => p.name.toLowerCase().includes(term));
  }

  // Apply filter
  const ownerFilter = ownerFromFilterKey(activeFilter);
  if (ownerFilter) {
    filtered = filtered.filter((p) => profileOwner(p) === ownerFilter);
  } else if (activeFilter === 'running') {
    filtered = filtered.filter((p) => runningProfiles.has(p.id));
  } else if (activeFilter === 'has_proxy') {
    filtered = filtered.filter((p) => Boolean(p.proxy_host));
  } else if (activeFilter === 'no_proxy') {
    filtered = filtered.filter((p) => !p.proxy_host);
  }

  if (activePlatformTab !== 'all') {
    filtered = filtered.filter((p) => getProfilePlatform(p) === activePlatformTab);
  }

  // Apply sort
  // A never-opened profile sorts by its creation, the same moment its row shows,
  // so a fresh one lands on top of "Last launched" rather than at the bottom.
  const sortValue = (p) => (currentSortKey === 'last_launched_at'
    ? p.last_launched_at || p.created_at || ''
    : p[currentSortKey] || '');
  filtered = [...filtered].sort((a, b) => {
    let aVal = sortValue(a);
    let bVal = sortValue(b);
    if (currentSortKey === 'name') {
      aVal = aVal.toLowerCase();
      bVal = bVal.toLowerCase();
    }
    if (aVal < bVal) return currentSortDir === 'asc' ? -1 : 1;
    if (aVal > bVal) return currentSortDir === 'asc' ? 1 : -1;
    return 0;
  });

  countEl.textContent = filtered.length;

  if (profiles.length === 0) {
    list.innerHTML = '';
    emptyState.classList.add('visible');
    document.querySelector('.profiles-layout').style.display = 'none';
    return;
  }

  emptyState.classList.remove('visible');
  document.querySelector('.profiles-layout').style.display = 'flex';

  list.innerHTML = filtered.map(p => {
    let fp = {};
    try { fp = JSON.parse(p.fingerprint || '{}'); } catch { fp = {}; }
    const isActive = p.id === selectedProfileId;
    // isRunningLocally: launched by current user on this machine
    const isRunningLocally = runningProfiles.has(p.id);
    // isRunningByOther: running on another machine / by another team member
    const isRunningByOther = !runningProfiles.has(p.id) && p.status === 'running';
    const isRunning = isRunningLocally || isRunningByOther;
    const isPending = pendingProfiles.has(p.id);
    // last_launched_at, not modified_at — the latter also moves on edits and on
    // every platform sync, which made never-opened profiles read as "just now".
    // A profile that was never opened counts from its creation, so a fresh one
    // reads "just now" instead of "never".
    const time = p.last_launched_at ? formatTime(p.last_launched_at) : (formatTime(p.created_at) || 'never');
    const timeTitle = p.last_launched_at ? 'Last opened' : 'Created, never opened';
    const systemLabel = getProfileSystemLabel(fp);
    const countryFlag = fp.locale?.flag || '';
    const countryCode = fp.locale?.country || '';
    
    return `
      <div class="profile-item ${isActive ? 'active' : ''} ${isRunningByOther ? 'other-running' : ''}" data-id="${p.id}" onclick="selectProfile(${p.id})">
        <div class="profile-item-header">
          <span class="profile-item-name">${escapeHtml(p.name)}</span>
          <span class="profile-item-time" title="${timeTitle}">${time}</span>
          <div class="profile-item-actions">
            <button class="profile-delete-btn"
                    onclick="event.stopPropagation(); confirmDeleteProfile(${p.id})"
                    title="Delete profile">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>
            </button>
            ${isRunning ? '' : `<button class="profile-delete-btn"
                    onclick="event.stopPropagation(); openNoAutomation(${p.id})"
                    title="Open without automation — for sites that block the automated browser (Google sign-in, Cloudflare sites like blackhatworld). Opens a plain Chrome window with an address bar.">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 0 20 15.3 15.3 0 0 1 0-20"/></svg>
            </button>`}
            <button class="profile-launch-btn ${isRunningLocally ? 'running' : isRunningByOther ? 'other-running' : ''} ${isPending ? 'pending' : ''}"
                    onclick="event.stopPropagation(); ${isPending ? '' : isRunningByOther ? `forceStopProfile(${p.id})` : isRunningLocally ? `stopProfile(${p.id})` : `launchProfile(${p.id})`}"
                    title="${isPending ? 'Please wait...' : isRunningByOther ? tr('Force stop (in use by {0})', escapeHtml(p.running_by || p.running_on || tr('another device'))) : isRunningLocally ? 'Stop' : 'Launch'}"
                    ${isPending ? 'disabled' : ''}>
              ${isPending
                ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>'
                : isRunningByOther
                ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>'
                : isRunningLocally
                ? '<svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>'
                : '<svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M8 5v14l11-7z"/></svg>'}
            </button>
          </div>
        </div>
        <div class="profile-item-meta">
          <div class="profile-item-badges">
            <span class="badge badge-os" title="${escapeHtml(systemLabel)}">${getOsBadgeMarkup(fp)}</span>
            ${countryFlag ? `<span class="badge badge-country" title="${countryCode}">${countryFlag}</span>` : ''}
          </div>
          <span class="profile-item-country">${p.created_by ? escapeHtml(p.created_by) : (countryCode || '')}</span>
          ${isRunningLocally ? '<span class="badge badge-status running">Running</span>' : ''}
          ${isRunningByOther ? `<span class="badge badge-status in-use" title="${p.running_by ? 'Running by ' + escapeHtml(p.running_by) + (p.running_on ? ' on ' + escapeHtml(p.running_on) : '') : 'Running on ' + escapeHtml(p.running_on || 'unknown device')}">In use${(p.running_by || p.running_on) ? ': ' + escapeHtml(p.running_by || p.running_on) : ''}</span>` : ''}
        </div>
        <span class="profile-item-engine">Chromium</span>
      </div>
    `;
  }).join('');
}

function selectProfile(id) {
  flushProxySave(); // недописаний проксі лягає в профіль, де його вписували
  selectedProfileId = id;
  clearAutoSaveTimer();
  renderProfilesList();
  loadProfileEditor(id);
  const fbTokenEl = document.getElementById('fb-token-input');
  if (fbTokenEl) { // токен одного профілю не має перейти до іншого; свій renderFbBlock підставить знову
    fbTokenEl.value = '';
    delete fbTokenEl.dataset.shown;
  }
  renderFbBlock();
  void refreshFacebookState(id);
}

async function backfillProxyLocaleForExistingProfiles(options = {}) {
  if (proxyLocaleBackfillRunning) return;
  proxyLocaleBackfillRunning = true;
  try {
    const force = Boolean(options.force);
    const candidates = profiles.filter((p) => {
      if (force) return true;
      let fp = {};
      try {
        fp = JSON.parse(p.fingerprint || '{}');
      } catch {
        fp = {};
      }
      const hasCountry = Boolean(fp?.locale?.country);
      const hasFlag = Boolean(fp?.locale?.flag);
      const language = String(fp?.locale?.language || '').toLowerCase();
      const isEnglish = language.startsWith('en');
      return !hasCountry || !hasFlag || !isEnglish;
    });
    if (!candidates.length) return;

    let changed = false;
    for (const profile of candidates) {
      try {
        const res = await window.api.syncProfileLocaleFromProxy(profile.id);
        if (res?.success) changed = true;
      } catch {
        // Silent backfill
      }
    }

    if (changed) {
      await loadData();
      renderProfilesList(document.getElementById('search-input')?.value || '');
      if (selectedProfileId) {
        if (isEditingProfile()) editorRefreshPending = true;
        else await loadProfileEditor(selectedProfileId);
      }
    }
  } finally {
    proxyLocaleBackfillRunning = false;
  }
}

async function loadProfileEditor(id) {
  let profile;
  try {
    profile = await window.api.getProfile(id);
  } catch (err) {
    if (isLoginRequiredError(err)) { showLoginModal(); return; }
    showToast('Failed to load profile: ' + (err.message || 'unknown error'), 'error');
    return;
  }
  if (!profile) {
    showToast('Profile not found', 'error');
    selectedProfileId = null;
    hideEditor();
    await loadData();
    renderProfilesList(document.getElementById('search-input')?.value || '');
    return;
  }

  let fp = {};
  try {
    fp = JSON.parse(profile.fingerprint || '{}');
  } catch {
    fp = {};
  }
  
  document.getElementById('profile-editor').style.display = '';
  document.getElementById('profile-info').style.display = '';

  suppressAutoSave = true;
  try {
    // Populate fields
    document.getElementById('editor-profile-name').value = profile.name;
    document.getElementById('editor-start-page').value = profile.start_page || 'https://whoer.net';
    const warmupEl = document.getElementById('editor-warmup-url');
    if (warmupEl) warmupEl.value = profile.warmup_url || '';
    document.getElementById('editor-tags').value = formatTagsInput(profile.tags);
    populateTagSuggestions();
    const createdByEl = document.getElementById('editor-created-by');
    if (createdByEl) createdByEl.value = profile.created_by || '';
    
    populateFolderSelect(profile.folder_id);
    populateGroupSelect(profile.group_id);

    // Platform selector
    const platformEl = document.getElementById('editor-platform');
    if (platformEl) platformEl.value = getProfilePlatform(profile) === 'other' ? 'other' : getProfilePlatform(profile);
    renderFbBlock(); // блок Facebook — лише коли платформа профілю вже в полі

    // Proxy fields — display current proxy as a plain string
    if (profile.proxy_host) {
      document.getElementById('editor-proxy-type').value = profile.proxy_type || 'http';
      let proxyStr = profile.proxy_host;
      if (profile.proxy_port) proxyStr += ':' + profile.proxy_port;
      if (profile.proxy_username) proxyStr += ':' + profile.proxy_username;
      if (profile.proxy_password) proxyStr += ':' + profile.proxy_password;
      document.getElementById('editor-proxy-value').value = proxyStr;
    } else {
      document.getElementById('editor-proxy-value').value = '';
    }
    void showStoredProxyCheck(profile);

    // Cookies — reset dropzone state and populate
    const cookies = profile.cookies || '[]';
    const cookiesJson = cookies !== '[]' ? cookies : '';
    const cookiesTextarea = document.getElementById('cookies-textarea');
    const cookiesDropzoneContent = document.querySelector('.cookies-dropzone-content');
    if (cookiesTextarea) cookiesTextarea.value = cookiesJson;
    if (cookiesJson) {
      if (cookiesTextarea) cookiesTextarea.style.display = 'block';
      if (cookiesDropzoneContent) cookiesDropzoneContent.style.display = 'none';
    } else {
      if (cookiesTextarea) cookiesTextarea.style.display = 'none';
      if (cookiesDropzoneContent) cookiesDropzoneContent.style.display = '';
    }

    // Advanced tab
    document.getElementById('editor-useragent').value = fp.userAgent || '';
    document.getElementById('editor-webgl-vendor').value = fp.webgl?.vendor || '';
    document.getElementById('editor-webgl-renderer').value = fp.webgl?.renderer || '';

    // Hardware tab
    document.getElementById('editor-cpu-cores').value = fp.hardware?.cpuCores || 4;
    document.getElementById('editor-memory-gb').value = fp.hardware?.memoryGb || 8;
    document.getElementById('editor-screen-w').value = fp.screen?.width || 1920;
    document.getElementById('editor-screen-h').value = fp.screen?.height || 1080;
    document.getElementById('editor-language').value = fp.locale?.language || 'en-US';
    document.getElementById('editor-timezone').value = fp.locale?.timezone || 'America/New_York';

    // Fingerprint mode selects (were never populated — changes appeared to work but reset on reopen)
    document.getElementById('editor-canvas-mode').value = fp.canvas?.mode || 'noise';
    document.getElementById('editor-audio-mode').value = fp.audio?.mode || 'noise';
    document.getElementById('editor-fonts-mode').value = fp.fontsMode || fp.fonts?.mode || 'emulate';
    document.getElementById('editor-webrtc-mode').value = fp.webrtc?.mode || 'disabled';
    document.getElementById('editor-media-mode').value = fp.mediaDevices?.mode || 'emulate';
    const geoMode = fp.geo?.mode || 'auto';
    document.getElementById('editor-geo-mode').value = geoMode;
    document.getElementById('editor-geo-lat').value = fp.geo?.latitude ?? '';
    document.getElementById('editor-geo-lon').value = fp.geo?.longitude ?? '';
    toggleGeoManualFields(geoMode);
    document.getElementById('editor-start-action').value = fp.startAction || 'open-page';

    // Notes
    document.getElementById('profile-notes').value = profile.notes || '';
  } finally {
    suppressAutoSave = false;
  }

  // Update open button
  const openBtn = document.getElementById('btn-open-profile');
  if (runningProfiles.has(id)) {
    openBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><rect x="6" y="6" width="12" height="12" rx="1"/></svg> Stop`;
    openBtn.style.background = 'linear-gradient(135deg, #f44336, #d32f2f)';
    openBtn.style.boxShadow = '0 2px 12px rgba(244, 67, 54, 0.3)';
  } else {
    openBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><path d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z"/><circle cx="12" cy="12" r="10"/></svg> Open`;
    openBtn.style.background = '';
    openBtn.style.boxShadow = '';
  }

  renderProfileInfo(profile, fp);
}

function renderProfileInfo(profile, fp) {
  const grid = document.getElementById('info-grid');
  const tagsText = formatTagsInput(profile.tags);
  const created = new Date(profile.created_at + 'Z').toLocaleString('uk-UA', { 
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' 
  });
  const modified = new Date(profile.modified_at + 'Z').toLocaleString('uk-UA', { 
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' 
  });

  grid.innerHTML = `
    <span class="info-label">Date Created:</span>
    <span class="info-value">${created}</span>
    
    <span class="info-label">Date Modified:</span>
    <span class="info-value">${modified}</span>
    
    <span class="info-label">Tags:</span>
    <span class="info-value">${tagsText ? escapeHtml(tagsText) : '<span class="text-muted">—</span>'}</span>
    
    <span class="info-label">OS:</span>
    <span class="info-value">${fp.osName || '—'}</span>
    
    <span class="info-label">Browser:</span>
    <span class="info-value">${fp.browserName || '—'} ${fp.browserVersion || ''}</span>
    
    <span class="info-label">CPU cores:</span>
    <span class="info-value">${fp.hardware?.cpuCores || '—'}</span>
    
    <span class="info-label">Memory GB:</span>
    <span class="info-value">${fp.hardware?.memoryGb || '—'}</span>
    
    <span class="info-label">WebRTC:</span>
    <span class="info-value">${fp.webrtc?.mode === 'disabled' ? 'Disabled' : fp.webrtc?.mode === 'fake' ? 'Fake' : 'Auto'}</span>
    
    <span class="info-label">Geolocation:</span>
    <span class="info-value">${fp.geo?.mode === 'block' ? 'Block' : fp.geo?.mode === 'manual' ? 'Manual' : 'Auto'}</span>

    <span class="info-label">TimeZone:</span>
    <span class="info-value">${fp.locale?.timezone || 'Auto'}</span>
    
    <span class="info-label">Language:</span>
    <span class="info-value">${fp.locale?.language || '—'} ${fp.locale?.flag || ''}</span>
    
    <span class="info-label">Country:</span>
    <span class="info-value">${fp.locale?.flag || ''} ${fp.locale?.country || '—'}</span>
    
    <span class="info-label">Media Devices:</span>
    <span class="info-value">${fp.mediaDevices?.mode === 'emulate' ? 'Emulate' : 'System'}</span>
    
    <span class="info-label">Window size:</span>
    <span class="info-value">${fp.windowSize?.mode === 'emulate' ? 'Emulate' : 'Real'}</span>
    
    <span class="info-label">Screen:</span>
    <span class="info-value">${fp.screen?.width || '?'}×${fp.screen?.height || '?'}</span>
    
    <span class="info-label">Fonts:</span>
    <span class="info-value">Emulate</span>
    
    <span class="info-label">Speech:</span>
    <span class="info-value">${fp.speech?.mode === 'emulate' ? 'Emulate' : 'System'}</span>
    
    <span class="info-label">Canvas:</span>
    <span class="info-value">${fp.canvas?.mode === 'noise' ? 'Noise' : 'System'}</span>
    
    <span class="info-label">Audio:</span>
    <span class="info-value">${fp.audio?.mode === 'noise' ? 'Noise' : 'System'}</span>
    
    <span class="info-label">WebGL:</span>
    <span class="info-value">${fp.webgl?.renderer ? truncate(fp.webgl.renderer, 45) : 'System'}</span>
    
    <span class="info-label">WebGL image:</span>
    <span class="info-value">${fp.webglImage?.mode === 'noise' ? 'Noise' : 'System'}</span>
    
    <span class="info-label">WebGPU:</span>
    <span class="info-value">${fp.webgpu?.mode === 'mask' ? 'Mask' : 'System'}</span>

    <span class="info-label">ClientRects:</span>
    <span class="info-value">${fp.clientRects?.mode === 'noise' ? 'Noise' : 'System'}</span>
    
    <span class="info-label">Platform:</span>
    <span class="info-value">${fp.platform || '—'}</span>
    
    <span class="info-label">User-Agent:</span>
    <span class="info-value info-value-small">${truncate(fp.userAgent || '—', 60)}</span>
    
    <span class="info-label">Start page:</span>
    <span class="info-value accent">${profile.start_page || 'https://whoer.net'}</span>
    
    <span class="info-label">At profile start:</span>
    <span class="info-value">${{ 'open-page': 'Open start page', 'continue-session': 'Continue session', 'new-tab': 'New tab' }[fp.startAction] || 'Open start page'}</span>
  `;
}

function hideEditor() {
  clearAutoSaveTimer();
  document.getElementById('profile-editor').style.display = 'none';
  document.getElementById('profile-info').style.display = 'none';
}

// ===== SELECT POPULATORS =====
function populateFolderSelect(selectedId) {
  const select = document.getElementById('editor-folder');
  select.innerHTML = folders.map(f =>
    `<option value="${f.id}" ${Number(f.id) === Number(selectedId) ? 'selected' : ''}>${escapeHtml(f.name)}</option>`
  ).join('');
}

function populateGroupSelect(selectedId) {
  const select = document.getElementById('editor-group');
  select.innerHTML = groups.map(g =>
    `<option value="${g.id}" ${Number(g.id) === Number(selectedId) ? 'selected' : ''}>${escapeHtml(g.name)}</option>`
  ).join('');
}

function populateProxySelect(_selectedId) {
  // Proxy library removed — proxy is stored per-profile only
}

// ===== ACCOUNT =====
async function refreshAccountPage() {
  try {
    await loadAccountStateUI();
  } catch (err) {
    console.error('Failed to refresh account page:', err);
  }
}

async function refreshSettingsPage() {
  try {
    const version = await window.api.getAppVersion();
    const versionEl = document.getElementById('settings-version');
    if (versionEl && version) versionEl.textContent = String(version).startsWith('v') ? version : `v${version}`;
    syncPlatformControls();
    const state = accountState || await window.api.getAccountState();
    const emailEl = document.getElementById('settings-account-email');
    if (emailEl) emailEl.textContent = state?.email || state?.displayName || 'Not logged in';
    const logoutBtn = document.getElementById('btn-settings-logout');
    if (logoutBtn) logoutBtn.disabled = !state?.isLoggedIn;
    const teamRow = document.getElementById('settings-team-row');
    const teamNameEl = document.getElementById('settings-team-name');
    if (teamRow && teamNameEl) {
      const teamName = state?.teamName || '';
      teamRow.style.display = teamName ? '' : 'none';
      teamNameEl.textContent = teamName || '—';
    }
  } catch (err) {
    console.error('Failed to refresh settings page:', err);
  }
}

function setAccountBusy(isBusy) {
  const loginBtn = document.getElementById('btn-account-login');
  const logoutBtn = document.getElementById('btn-account-logout');

  if (loginBtn) loginBtn.disabled = isBusy;
  if (logoutBtn) logoutBtn.disabled = isBusy;
  const modalLoginBtn = document.getElementById('btn-modal-login');
  if (modalLoginBtn) modalLoginBtn.disabled = isBusy;
  const updateInstallBtn = document.getElementById('btn-update-lock-install');
  if (updateInstallBtn) updateInstallBtn.disabled = isBusy;
  const updateRestartBtn = document.getElementById('btn-update-lock-restart');
  if (updateRestartBtn) updateRestartBtn.disabled = isBusy;
}

function setMandatoryUpdateButtonsBusy(isBusy) {
  const updateInstallBtn = document.getElementById('btn-update-lock-install');
  if (updateInstallBtn) updateInstallBtn.disabled = isBusy;
  const updateRestartBtn = document.getElementById('btn-update-lock-restart');
  if (updateRestartBtn) updateRestartBtn.disabled = isBusy;
  const updateLaterBtn = document.getElementById('btn-update-lock-later');
  if (updateLaterBtn) updateLaterBtn.disabled = isBusy;
}

async function loadAccountStateUI() {
  accountState = await window.api.getAccountState();
  renderAccountState(accountState);
}

function renderAccountState(state) {
  const metaEl = document.getElementById('account-meta');
  if (!metaEl) return;

  const isLoggedIn = Boolean(state?.isLoggedIn);
  const name = state?.displayName ? escapeHtml(state.displayName) : '—';
  const email = state?.email ? escapeHtml(state.email) : '—';
  metaEl.innerHTML = `
    <div><strong>Name:</strong> ${name}</div>
    <div><strong>Email:</strong> ${email}</div>
  `;

  const logoutBtn = document.getElementById('btn-account-logout');
  if (logoutBtn) logoutBtn.disabled = !isLoggedIn;
}

function renderSettingsUpdateButton() {
  const pending = Boolean(availableUpdateInfo);
  // A waiting update has to be visible from anywhere, not only on the page that
  // happens to mention it — since an ordinary release no longer interrupts anyone,
  // this badge is the only thing that says one is there at all.
  const badge = document.getElementById('nav-settings-badge');
  if (badge) badge.classList.toggle('hidden', !pending);

  const btn = document.getElementById('btn-settings-check-update');
  if (!btn) return;
  if (pending) {
    // Naming the version answers the question the button raises, so nobody has to
    // open the window to find out what is actually waiting.
    const version = availableUpdateInfo.version ? ` to v${availableUpdateInfo.version}` : '';
    btn.textContent = `Update${version}`;
    btn.classList.remove('btn-save');
    btn.classList.add('btn-open', 'update-ready');
    return;
  }
  btn.textContent = 'Check for updates';
  btn.classList.remove('btn-open', 'update-ready');
  btn.classList.add('btn-save');
}

async function loginAccount() {
  setLoginModalError('');
  setAccountBusy(true);
  try {
    accountState = await window.api.loginAccount({ mode: 'web' });
    renderAccountState(accountState);
    await loadData();
    renderProfilesList();
    void runProfileCloudSync({ silent: true, fullPull: true });
    hideLoginModal();
    showToast('Login successful', 'success');
  } catch (err) {
    const msg = err.message || 'Login failed';
    setLoginModalError(msg);
    showToast(msg, 'error');
  } finally {
    setAccountBusy(false);
  }
}

async function loginFromModal() {
  setLoginModalError('');
  setAccountBusy(true);
  const reopenEl = document.getElementById('login-modal-reopen');
  if (reopenEl) reopenEl.classList.add('hidden');

  // Kick off the login without awaiting — so we can fetch the auth URL once it's opened.
  const loginPromise = window.api.loginAccount({ mode: 'web' });

  // After a short delay, fetch the pending auth URL and show the re-open button.
  const reopenTimer = setTimeout(async () => {
    try {
      const url = await window.api.getPendingAuthUrl?.();
      if (url && reopenEl) reopenEl.classList.remove('hidden');
    } catch (_) {}
  }, 1000);

  try {
    accountState = await loginPromise;
    renderAccountState(accountState);
    await loadData();
    renderProfilesList();
    void runProfileCloudSync({ silent: true, fullPull: true });
    hideLoginModal();
    showToast('Login successful', 'success');
  } catch (err) {
    const msg = err.message || 'Login failed';
    setLoginModalError(msg);
    showToast(msg, 'error');
  } finally {
    clearTimeout(reopenTimer);
    setAccountBusy(false);
    if (reopenEl) reopenEl.classList.add('hidden');
  }
}

async function logoutAccount() {
  setAccountBusy(true);
  try {
    accountState = await window.api.logoutAccount({ clearSaved: false });
    renderAccountState(accountState);
    profiles = [];
    proxies = [];
    folders = [];
    groups = [];
    selectedProfileId = null;
    clearAutoSaveTimer();
    runningProfiles = new Set();
    hideEditor();
    renderProfilesList();
    showLoginModal();
    showToast('Logged out', 'success');
  } catch (err) {
    showToast(err.message || 'Logout failed', 'error');
  } finally {
    setAccountBusy(false);
  }
}

function showLoginModal() {
  const modal = document.getElementById('login-modal');
  if (modal) modal.classList.remove('hidden');
}

function hideLoginModal() {
  const modal = document.getElementById('login-modal');
  if (modal) modal.classList.add('hidden');
  setLoginModalError('');
}

function setLoginModalError(message) {
  const errorEl = document.getElementById('login-modal-error');
  if (!errorEl) return;
  const msg = String(message || '').trim();
  if (!msg) {
    errorEl.textContent = '';
    errorEl.classList.add('hidden');
    return;
  }
  errorEl.textContent = msg;
  errorEl.classList.remove('hidden');
}

async function maybeShowLoginModal() {
  try {
    const state = await window.api.getAccountState();
    if (state?.isLoggedIn) {
      hideLoginModal();
      return true;
    }
    showLoginModal();
    return false;
  } catch (err) {
    console.error('Failed to check account state for modal:', err);
    showLoginModal();
    return false;
  }
}

function handleUpdateStatus(data) {
  if (!data || !data.state) return;

  if (data.state === 'latest') {
    availableUpdateInfo = null;
    renderSettingsUpdateButton();
    return;
  }

  // An ordinary release is offered, never imposed: it only lights up the Settings
  // button, so nothing interrupts whatever the user is in the middle of.
  if (data.state === 'available') {
    availableUpdateInfo = {
      version: data.version || null,
      currentVersion: data.currentVersion || null,
      mandatory: false,
      downloaded: Boolean(data.downloaded || data.localFilePath),
      localFilePath: data.localFilePath || null,
    };
    renderSettingsUpdateButton();
    return;
  }

  if (data.state === 'required') {
    availableUpdateInfo = {
      version: data.version || null,
      currentVersion: data.currentVersion || null,
      mandatory: true,
      downloaded: Boolean(data.downloaded || data.localFilePath),
      localFilePath: data.localFilePath || null,
    };
    renderSettingsUpdateButton();
    showMandatoryUpdateModal(data);
    return;
  }

  if (data.state === 'mandatory_downloading') {
    mandatoryUpdateFlow.downloading = true;
    mandatoryUpdateFlow.downloaded = false;
    mandatoryUpdateFlow.error = '';
    mandatoryUpdateFlow.progress = Number(data.percent || 0);
    mandatoryUpdateFlow.downloadedBytes = Number(data.downloadedBytes || 0);
    mandatoryUpdateFlow.totalBytes = Number(data.totalBytes || 0);
    if (data.version) mandatoryUpdateFlow.version = data.version;
    renderMandatoryUpdateUi();
    return;
  }

  if (data.state === 'mandatory_downloaded') {
    mandatoryUpdateFlow.downloading = false;
    mandatoryUpdateFlow.downloaded = true;
    mandatoryUpdateFlow.error = '';
    mandatoryUpdateFlow.progress = 100;
    mandatoryUpdateFlow.downloadedBytes = Number(data.downloadedBytes || 0);
    mandatoryUpdateFlow.totalBytes = Number(data.totalBytes || 0);
    if (data.version) mandatoryUpdateFlow.version = data.version;
    renderMandatoryUpdateUi();
    return;
  }

  if (data.state === 'mandatory_download_error') {
    mandatoryUpdateFlow.downloading = false;
    mandatoryUpdateFlow.downloaded = false;
    mandatoryUpdateFlow.error = data.message || 'Failed to download update.';
    renderMandatoryUpdateUi();
    return;
  }

  if (data.state === 'mandatory_download_retry') {
    mandatoryUpdateFlow.downloading = true;
    mandatoryUpdateFlow.error = data.message || '';
    renderMandatoryUpdateUi();
    return;
  }

  if (data.state === 'mandatory_installer_opened') {
    mandatoryUpdateFlow.installerOpened = true;
    mandatoryUpdateFlow.error = '';
    renderMandatoryUpdateUi();
    return;
  }

  if (data.state === 'available' && data.version) {
    availableUpdateInfo = {
      version: data.version,
      currentVersion: data.currentVersion || mandatoryUpdateFlow.currentVersion || null,
    };
    renderSettingsUpdateButton();
    showMandatoryUpdateModal({
      version: data.version,
      currentVersion: null
    });
    return;
  }
}

function showMandatoryUpdateModal(data = {}) {
  // Only a release published as mandatory removes the way out. Opening this window
  // from Settings for an ordinary update must always leave "Later" available.
  mandatoryUpdateRequired = data?.mandatory === true;
  availableUpdateInfo = {
    version: data?.version || mandatoryUpdateFlow.version || null,
    currentVersion: data?.currentVersion || mandatoryUpdateFlow.currentVersion || null,
    mandatory: mandatoryUpdateRequired,
    downloaded: Boolean(data?.downloaded || data?.localFilePath || mandatoryUpdateFlow.downloaded),
    localFilePath: data?.localFilePath || null,
  };
  renderSettingsUpdateButton();

  mandatoryUpdateFlow = {
    version: data?.version || mandatoryUpdateFlow.version || null,
    currentVersion: data?.currentVersion || mandatoryUpdateFlow.currentVersion || null,
    downloading: false,
    downloaded: Boolean(data?.downloaded || data?.localFilePath || mandatoryUpdateFlow.downloaded),
    progress: Number(data?.downloaded ? 100 : mandatoryUpdateFlow.progress || 0),
    downloadedBytes: Number(mandatoryUpdateFlow.downloadedBytes || 0),
    totalBytes: Number(mandatoryUpdateFlow.totalBytes || 0),
    error: '',
    installerOpened: false,
  };

  const modal = document.getElementById('update-lock-modal');
  const text = document.getElementById('update-lock-text');
  const versionEl = document.getElementById('update-lock-version');
  const laterBtn = document.getElementById('btn-update-lock-later');
  if (text) {
    text.textContent = mandatoryUpdateRequired
      ? 'This is a required update. Install it to keep using Anty Browser.'
      : 'A new version is available. You can update now or continue using this version.';
  }
  if (laterBtn) laterBtn.classList.toggle('hidden', mandatoryUpdateRequired);
  if (versionEl) {
    const nextVersion = mandatoryUpdateFlow.version ? `v${mandatoryUpdateFlow.version}` : '';
    const currentVersion = mandatoryUpdateFlow.currentVersion ? `v${mandatoryUpdateFlow.currentVersion}` : '';
    if (nextVersion) {
      versionEl.textContent = currentVersion ? `${currentVersion} → ${nextVersion}` : nextVersion;
      versionEl.classList.remove('hidden');
    } else {
      versionEl.classList.add('hidden');
    }
  }
  if (modal) modal.classList.remove('hidden');
  renderMandatoryUpdateUi();
}

function hideUpdateModal() {
  const modal = document.getElementById('update-lock-modal');
  if (modal) modal.classList.add('hidden');
  mandatoryUpdateRequired = false;
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!value || value < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let current = value;
  let idx = 0;
  while (current >= 1024 && idx < units.length - 1) {
    current /= 1024;
    idx += 1;
  }
  return `${current.toFixed(current >= 100 || idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function renderMandatoryUpdateUi() {
  const primaryBtn = document.getElementById('btn-update-lock-install');
  const restartBtn = document.getElementById('btn-update-lock-restart');
  const statusEl = document.getElementById('update-lock-substatus');
  const progressEl = document.getElementById('update-lock-progress');
  const progressFillEl = document.getElementById('update-lock-progress-fill');
  const progressPctEl = document.getElementById('update-lock-progress-pct');
  if (!primaryBtn || !restartBtn || !statusEl || !progressEl || !progressFillEl) return;

  if (mandatoryUpdateFlow.downloading) {
    const pct = Math.min(100, Math.max(0, Number(mandatoryUpdateFlow.progress || 0)));
    primaryBtn.textContent = 'Downloading...';
    primaryBtn.disabled = true;
    restartBtn.classList.add('hidden');
    if (mandatoryUpdateFlow.error) {
      statusEl.textContent = `${mandatoryUpdateFlow.error} Retrying...`;
    } else {
      const dl = formatBytes(mandatoryUpdateFlow.downloadedBytes);
      const total = formatBytes(mandatoryUpdateFlow.totalBytes);
      statusEl.textContent = mandatoryUpdateFlow.totalBytes > 0
        ? `${dl} of ${total}`
        : dl;
    }
    progressEl.classList.remove('hidden');
    progressFillEl.style.width = `${pct}%`;
    if (progressPctEl) progressPctEl.textContent = `${pct.toFixed(0)}%`;
    return;
  }

  primaryBtn.disabled = false;
  progressEl.classList.add('hidden');
  progressFillEl.style.width = `${Math.min(100, Math.max(0, Number(mandatoryUpdateFlow.progress || 0)))}%`;

  if (missingInstallerCount >= MAX_INSTALLER_REDOWNLOADS) {
    primaryBtn.textContent = 'Download manually';
    restartBtn.classList.add('hidden');
    statusEl.textContent = 'The installer was removed right after downloading — most likely by your antivirus. Download it from the releases page and run it.';
    return;
  }

  if (mandatoryUpdateFlow.error) {
    primaryBtn.textContent = 'Retry Download';
    restartBtn.classList.add('hidden');
    statusEl.textContent = mandatoryUpdateFlow.error;
    return;
  }

  if (mandatoryUpdateFlow.downloaded) {
    primaryBtn.textContent = mandatoryUpdateFlow.installerOpened ? 'Open Installer Again' : 'Install Update';
    if (mandatoryUpdateFlow.installerOpened) {
      restartBtn.textContent = 'Quit for Install';
      restartBtn.classList.remove('hidden');
      statusEl.textContent = 'DMG opened. Drag Anty Browser to Applications, then quit and reopen.';
    } else {
      restartBtn.classList.add('hidden');
      statusEl.textContent = 'Download complete. Click Install Update to open the DMG.';
    }
    return;
  }

  primaryBtn.textContent = 'Update Now';
  restartBtn.classList.add('hidden');
  statusEl.textContent = '';
}

async function triggerMandatoryUpdateDownload() {
  if (mandatoryUpdateOpenInProgress) return;
  mandatoryUpdateOpenInProgress = true;
  try {
    mandatoryUpdateFlow.error = '';
    mandatoryUpdateFlow.downloading = true;
    mandatoryUpdateFlow.progress = 0;
    renderMandatoryUpdateUi();

    const result = await window.api.downloadMandatoryUpdate({ retryCount: 3 });
    if (!result?.ok) {
      mandatoryUpdateFlow.downloading = false;
      mandatoryUpdateFlow.downloaded = false;
      mandatoryUpdateFlow.error = result?.message || 'Failed to download update';
      renderMandatoryUpdateUi();
      showToast(mandatoryUpdateFlow.error, 'error');
      return;
    }

    mandatoryUpdateFlow.downloading = false;
    mandatoryUpdateFlow.downloaded = true;
    mandatoryUpdateFlow.error = '';
    mandatoryUpdateFlow.progress = 100;
    renderMandatoryUpdateUi();
    showToast('Update downloaded', 'success');
  } catch (err) {
    mandatoryUpdateFlow.downloading = false;
    mandatoryUpdateFlow.downloaded = false;
    mandatoryUpdateFlow.error = err.message || 'Failed to download update';
    renderMandatoryUpdateUi();
    showToast('Failed to download update: ' + err.message, 'error');
  } finally {
    mandatoryUpdateOpenInProgress = false;
  }
}

async function handleMandatoryUpdatePrimaryAction() {
  if (mandatoryUpdateFlow.downloading) return;
  if (missingInstallerCount >= MAX_INSTALLER_REDOWNLOADS) {
    void window.api.openExternal(RELEASES_PAGE_URL);
    return;
  }
  if (!mandatoryUpdateFlow.downloaded) {
    await triggerMandatoryUpdateDownload();
    return;
  }

  try {
    const opened = await window.api.openUpdateInstaller();
    // No installer on disk. "Retry Download" used to keep reopening the same missing
    // path; now the download is forgotten, fetched again and — once it is there — opened
    // right away, so the user still ends up installing. Only after
    // MAX_INSTALLER_REDOWNLOADS vanished downloads are they sent to the releases page.
    // The same trap without a file at all: this window thought the update was downloaded
    // while the main process had nothing ("Download the update first.") — fetch it too.
    if (opened?.reason === 'missing_local_installer' || opened?.reason === 'not_downloaded') {
      const vanished = opened.reason === 'missing_local_installer';
      if (vanished) missingInstallerCount += 1;
      mandatoryUpdateFlow.downloaded = false;
      mandatoryUpdateFlow.installerOpened = false;
      if (missingInstallerCount >= MAX_INSTALLER_REDOWNLOADS) {
        mandatoryUpdateFlow.error = '';
        renderMandatoryUpdateUi();
        return;
      }
      if (vanished) showToast(opened.message, 'error');
      await triggerMandatoryUpdateDownload();
      if (mandatoryUpdateFlow.downloaded) await handleMandatoryUpdatePrimaryAction();
      return;
    }
    if (!opened?.ok) {
      mandatoryUpdateFlow.error = opened?.message || 'Failed to open installer';
      renderMandatoryUpdateUi();
      showToast(mandatoryUpdateFlow.error, 'error');
      return;
    }

    if (opened?.action === 'quit_and_install' || opened?.action === 'opened_installer_and_quit') {
      showToast('Installer opened. Closing app for install...', 'success');
      setMandatoryUpdateButtonsBusy(true);
      setTimeout(() => {
        void window.api.quitApp().catch(() => {});
      }, 900);
      return;
    }

    mandatoryUpdateFlow.error = '';
    mandatoryUpdateFlow.installerOpened = true;
    renderMandatoryUpdateUi();
    showToast('Installer opened', 'success');
  } catch (err) {
    mandatoryUpdateFlow.error = err.message || 'Failed to open installer';
    renderMandatoryUpdateUi();
    showToast(mandatoryUpdateFlow.error, 'error');
  }
}

async function handleMandatoryRestartAction() {
  try {
    await window.api.quitApp();
  } catch (err) {
    showToast('Failed to quit app: ' + err.message, 'error');
  }
}

function isLoginRequiredError(err) {
  const message = err?.message || String(err || '');
  return message.includes('LOGIN_REQUIRED') || message.toLowerCase().includes('session expired');
}

// ===== HELPERS =====
function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function truncate(str, maxLen) {
  if (!str || str.length <= maxLen) return str;
  return str.substring(0, maxLen) + '…';
}

function formatTime(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr + 'Z');
  const now = new Date();
  const diff = now - d;
  
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
  if (diff < 86400000) {
    const h = Math.floor(diff / 3600000);
    const m = Math.floor((diff % 3600000) / 60000);
    return `${h}:${String(m).padStart(2, '0')}`;
  }
  
  return d.toLocaleDateString('uk-UA', { day: '2-digit', month: '2-digit' });
}


function getProfileCreatorLabel(profile) {
  if (profile?.team_id) return 'Team';
  if (profile?.remote_id) return 'Platform';
  return 'Local';
}

function getOsType(fp) {
  const source = [
    fp?.osShort,
    fp?.osName,
    fp?.platform,
    fp?.userAgent,
  ].filter(Boolean).join(' ').toLowerCase();

  if (!source) return 'unknown';
  if (source.includes('win')) return 'windows';
  if (source.includes('mac') || source.includes('darwin') || source.includes('os x') || source.includes('macintosh')) return 'apple';
  if (source.includes('iphone') || source.includes('ios')) return 'ios';
  if (source.includes('android')) return 'android';
  if (source.includes('linux')) return 'linux';
  return 'unknown';
}

function getOsBadgeMarkup(fp) {
  const type = getOsType(fp);
  if (type === 'windows') {
    return '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M0.6 2.7L6.9 1.8v5.7H0.6V2.7zm7.4-1l7-1v6.8h-7V1.7zM0.6 8.5h6.3v5.7l-6.3-.9V8.5zm7.4 0h7v6.8l-7-1V8.5z" fill="currentColor"/></svg>';
  }
  if (type === 'apple' || type === 'ios') {
    return '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M11.5 8.2c0-1.6 1.3-2.4 1.3-2.4-.7-1-1.8-1.1-2.2-1.1-.9-.1-1.7.5-2.2.5-.5 0-1.1-.5-1.9-.4-1 .1-1.9.6-2.4 1.5-1.1 1.8-.3 4.5.8 6 .5.7 1.1 1.5 1.9 1.5.8 0 1.1-.5 2-.5.9 0 1.2.5 2 .5.8 0 1.4-.7 1.9-1.4.6-.8.8-1.6.8-1.7 0 0-1.5-.6-1.5-2.5zM10 3.5c.4-.5.7-1.2.6-1.9-.6 0-1.3.4-1.7.9-.4.5-.8 1.2-.7 1.9.7.1 1.4-.3 1.8-.9z" fill="currentColor"/></svg>';
  }
  if (type === 'linux') return '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="currentColor"><path d="M8 1C5.8 1 4 3 4 5.5c0 1.2.4 2.3 1 3.1-.3.4-.5.9-.5 1.4 0 .6.2 1.1.6 1.5C4.4 12 4 12.8 4 13.5c0 .8.6 1.5 1.5 1.5h5c.9 0 1.5-.7 1.5-1.5 0-.7-.4-1.5-1.1-2C11.3 11.1 11.5 10.6 11.5 10c0-.5-.2-1-.5-1.4.6-.8 1-1.9 1-3.1C12 3 10.2 1 8 1zm0 1.5c1.4 0 2.5 1.3 2.5 3S9.4 8.5 8 8.5 5.5 7.2 5.5 5.5 6.6 2.5 8 2.5zM6.5 6c.3 0 .5.2.5.5S6.8 7 6.5 7 6 6.8 6 6.5 6.2 6 6.5 6zm3 0c.3 0 .5.2.5.5S9.8 7 9.5 7 9 6.8 9 6.5 9.2 6 9.5 6zM8 9.5c.8 0 1.5.3 1.9.8H6.1c.4-.5 1.1-.8 1.9-.8zm-2.5 2h5c.3 0 .5.2.5.5s-.2.5-.5.5h-5c-.3 0-.5-.2-.5-.5s.2-.5.5-.5z"/></svg>';
  if (type === 'android') return '🤖';
  return '💻';
}

function getProfileSystemLabel(fp) {
  const source = [
    fp?.osName,
    fp?.osShort,
    fp?.platform,
    fp?.userAgent
  ].filter(Boolean).join(' ').toLowerCase();

  if (source.includes('win')) return 'Windows';
  if (source.includes('mac') || source.includes('darwin') || source.includes('os x') || source.includes('macintosh')) return 'macOS';
  if (source.includes('iphone') || source.includes('ios')) return 'iOS';
  if (source.includes('android')) return 'Android';
  if (source.includes('linux')) return 'Linux';

  const fallback = String(fp?.osName || fp?.platform || '').trim();
  return fallback || 'Unknown';
}

function parseCookiesInput(rawText, { importExpired = true } = {}) {
  const text = String(rawText || '').trim();
  if (!text) return { ok: true, cookies: [] };

  const direct = tryParseCookiesArray(text);
  if (direct.ok) {
    const cookies = importExpired ? direct.cookies : filterExpiredCookies(direct.cookies);
    return { ok: true, cookies };
  }

  const candidates = extractJsonArrays(text);
  const collected = [];
  for (const candidate of candidates) {
    const parsed = tryParseCookiesArray(candidate);
    if (parsed.ok && parsed.cookies.length > 0) {
      collected.push(...parsed.cookies);
    }
  }

  if (!collected.length) {
    return { ok: false, error: 'Invalid cookies JSON. Paste JSON array of cookies.' };
  }

  const cookies = importExpired ? collected : filterExpiredCookies(collected);
  return { ok: true, cookies: dedupeCookies(cookies) };
}

function filterExpiredCookies(cookies) {
  const nowSec = Date.now() / 1000;
  return cookies.filter((c) => {
    if (c.expires == null) return true;
    return c.expires > nowSec;
  });
}

function tryParseCookiesArray(input) {
  try {
    const value = JSON.parse(input);
    if (!Array.isArray(value)) {
      return { ok: false, error: 'Cookies value must be an array.' };
    }
    const cookies = value.map(normalizeCookie).filter(Boolean);
    if (!cookies.length) {
      return { ok: false, error: 'No valid cookies found in JSON.' };
    }
    return { ok: true, cookies: dedupeCookies(cookies) };
  } catch {
    return { ok: false, error: 'Invalid JSON.' };
  }
}

function extractJsonArrays(text) {
  const chunks = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '[') {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }

    if (ch === ']' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        chunks.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }

  return chunks;
}

function normalizeSameSite(value) {
  const v = String(value || '').trim().toLowerCase();
  if (!v || v === 'unspecified' || v === 'no_restriction') return null;
  if (v === 'lax') return 'Lax';
  if (v === 'strict') return 'Strict';
  if (v === 'none') return 'None';
  return null;
}

function normalizeCookie(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const name = String(raw.name || '').trim();
  const value = raw.value == null ? '' : String(raw.value);
  if (!name) return null;

  const url = String(raw.url || '').trim();
  const domain = String(raw.domain || '').trim();
  const path = String(raw.path || '/').trim() || '/';

  const cookie = { name, value };
  if (url) {
    cookie.url = url;
  } else if (domain) {
    cookie.domain = domain;
    cookie.path = path;
  } else {
    return null;
  }

  if (typeof raw.httpOnly === 'boolean') cookie.httpOnly = raw.httpOnly;
  if (typeof raw.secure === 'boolean') cookie.secure = raw.secure;

  const sameSite = normalizeSameSite(raw.sameSite);
  if (sameSite) cookie.sameSite = sameSite;
  if (cookie.sameSite === 'None' && cookie.secure !== true) cookie.secure = true;

  const expiresNum = Number(raw.expires ?? raw.expirationDate);
  if (Number.isFinite(expiresNum) && expiresNum > 0 && !raw.session) {
    cookie.expires = expiresNum;
  }

  return cookie;
}

function dedupeCookies(cookies) {
  const map = new Map();
  for (const cookie of cookies) {
    const scope = cookie.url || `${cookie.domain || ''}${cookie.path || ''}`;
    const key = `${cookie.name}::${scope}`;
    map.set(key, cookie);
  }
  return Array.from(map.values());
}

const _toastQueue = [];
let _toastVisible = 0;
const TOAST_MAX = 3;
const TOAST_DURATION = 3000;

function showToast(message, type = 'success') {
  if (_toastVisible >= TOAST_MAX) {
    // Replace oldest if queue is full
    const oldest = document.querySelector('.toast');
    if (oldest) { oldest.style.opacity = '0'; setTimeout(() => oldest.remove(), 200); _toastVisible--; }
  }

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `${type === 'success' ? '✅' : '❌'}<span>${escapeHtml(message)}</span>`;

  // Stack toasts vertically
  const offset = _toastVisible * 52;
  toast.style.setProperty('--toast-offset', `${offset}px`);

  document.body.appendChild(toast);
  _toastVisible++;

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(20px)';
    setTimeout(() => {
      toast.remove();
      _toastVisible = Math.max(0, _toastVisible - 1);
      // Re-stack remaining toasts
      document.querySelectorAll('.toast').forEach((t, i) => {
        t.style.setProperty('--toast-offset', `${i * 52}px`);
      });
    }, 300);
  }, TOAST_DURATION);
}

// Make functions globally accessible for onclick handlers
window.selectProfile = selectProfile;
window.launchProfile = launchProfile;
window.connectFacebook = connectFacebook;
window.stopProfile = stopProfile;
window.deleteProfile = deleteProfile;
window.confirmDeleteProfile = confirmDeleteProfile;

// ===== PROXY MANAGER =====
// The proxy IPC surface (list/create/update/delete/usage-count/check) already existed;
// this is the UI that finally uses it. Check results are written back through
// updateProxy so a status survives leaving the tab.
const svgIcon = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const ICON_CHECK = svgIcon('<circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/>');
const ICON_EDIT = svgIcon('<path d="M4 20h4L19 9a2.5 2.5 0 10-4-3L4 16v4z"/><path d="M14.5 6.5l3 3"/>');
const ICON_TRASH = svgIcon('<path d="M4 7h16"/><path d="M9 7V4.5h6V7"/><path d="M6 7l.9 12.1A2 2 0 008.9 21h6.2a2 2 0 002-1.9L18 7"/><path d="M10 11.5v5M14 11.5v5"/>');
const ICON_ROTATE = svgIcon('<path d="M20 12a8 8 0 11-2.6-5.9"/><path d="M20 4v4h-4"/>');

let proxiesCache = [];
let proxyUsageCache = {};
let proxySearchTerm = '';
const proxyChecking = new Set();

function proxyLabel(p) {
  return `${p.host || '?'}:${p.port || 0}`;
}

function utcStamp() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

async function renderProxyList() {
  const listEl = document.getElementById('proxy-list');
  if (!listEl) return;
  try {
    proxiesCache = (await window.api.getProxies()) || [];
  } catch (err) {
    listEl.innerHTML = `<div class="empty-state visible"><p>Could not load proxies: ${escapeHtml(err.message || 'unknown error')}</p></div>`;
    return;
  }
  // listProfiles already carries proxy_id, so one call replaces a usage-count round
  // trip per proxy and gives the profile names the usage popup needs.
  let profileRows = [];
  try { profileRows = (await window.api.getProfiles()) || []; } catch (_) { profileRows = []; }
  proxyUsageCache = {};
  for (const row of profileRows) {
    if (!row.proxy_id) continue;
    (proxyUsageCache[row.proxy_id] ||= []).push(row.name || `Profile ${row.id}`);
  }
  paintProxyList();
}

function paintProxyList() {
  const listEl = document.getElementById('proxy-list');
  const countEl = document.getElementById('proxy-count');
  if (!listEl) return;

  const term = proxySearchTerm.trim().toLowerCase();
  const rows = term
    ? proxiesCache.filter((p) => `${p.host} ${p.port} ${p.name} ${p.username}`.toLowerCase().includes(term))
    : proxiesCache;

  if (countEl) {
    countEl.textContent = term
      ? `${rows.length} of ${proxiesCache.length}`
      : (proxiesCache.length === 1 ? tr('{0} proxy', 1) : tr('{0} proxies', proxiesCache.length));
  }

  if (!rows.length) {
    listEl.innerHTML = proxiesCache.length
      ? '<div class="empty-state visible"><p>Nothing matches that search.</p></div>'
      : '<div class="empty-state visible"><p>No proxies yet. Paste one above to get started.</p></div>';
    return;
  }

  listEl.innerHTML = rows.map((p) => {
    const users = proxyUsageCache[p.id] || [];
    const used = users.length;
    const checking = proxyChecking.has(p.id);
    const status = checking ? 'checking' : (p.last_check_status === 'ok' ? 'ok' : (p.last_check_status === 'fail' ? 'fail' : ''));

    // Imported proxies get name = host, which would just repeat the address.
    const showName = p.name && p.name !== p.host && p.name !== proxyLabel(p);
    const meta = [String(p.type || 'http').toUpperCase()];
    if (p.username) meta.push(escapeHtml(p.username));
    if (checking) {
      meta.push('checking...');
    } else if (p.last_check_status === 'ok') {
      if (p.last_check_ip) meta.push(escapeHtml(p.last_check_ip));
      if (p.last_check_country) meta.push(`${flagFromCountryCode(p.last_check_country_code || countryCodeFromName(p.last_check_country))} ${escapeHtml(p.last_check_country)}`.trim());
      if (p.last_check_at) meta.push(tr('checked {0}', escapeHtml(formatTime(p.last_check_at))));
    } else if (p.last_check_status === 'fail') {
      meta.push(`<span class="fail-text">${escapeHtml(p.last_check_error || 'check failed')}</span>`);
    } else {
      meta.push(tr('not checked'));
    }

    return `
      <div class="proxy-row" data-id="${p.id}">
        <span class="proxy-dot ${status}"></span>
        <div class="proxy-main">
          <div class="proxy-host">${escapeHtml(proxyLabel(p))}${showName
            ? `<button class="proxy-name" title="Rename" onclick="proxyRename(${p.id})">${escapeHtml(p.name)}</button>`
            : `<button class="proxy-name add" title="Add a name" onclick="proxyRename(${p.id})">${tr('+ name')}</button>`}</div>
          <div class="proxy-meta">${meta.join(' · ')}</div>
        </div>
        ${used
          ? `<button class="proxy-usage link" title="Show profiles" onclick="proxyShowProfiles(${p.id})">${used === 1 ? tr('used by {0} profile', 1) : tr('used by {0} profiles', used)}</button>`
          : '<span class="proxy-usage unused">unused</span>'}
        <div class="proxy-actions">
          ${p.ip_change_link ? `<button class="icon-btn" title="Open IP change link" onclick="proxyRotate(${p.id})">${ICON_ROTATE}</button>` : ''}
          <button class="icon-btn" title="Check proxy" onclick="proxyCheck(${p.id})" ${checking ? 'disabled' : ''}>${ICON_CHECK}</button>
          <button class="icon-btn" title="Edit" onclick="proxyEdit(${p.id})">${ICON_EDIT}</button>
          <button class="icon-btn btn-delete" title="Delete" onclick="proxyDelete(${p.id})">${ICON_TRASH}</button>
        </div>
      </div>`;
  }).join('');
}

async function addProxiesFromInput() {
  const valueEl = document.getElementById('proxy-add-value');
  const typeEl = document.getElementById('proxy-add-type');
  const raw = (valueEl?.value || '').trim();
  if (!raw) return;

  // One proxy per line, so a whole list can be pasted in at once.
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let added = 0;
  const failed = [];

  for (const line of lines) {
    const parsed = parseProxyInput(line, typeEl?.value || 'http');
    if (!parsed || !parsed.host || !parsed.port) { failed.push(line); continue; }
    try {
      await window.api.createProxy(parsed);
      added += 1;
    } catch (_) {
      failed.push(line);
    }
  }

  if (added) valueEl.value = failed.join('\n');
  window.__proxyAddAutoGrow?.();
  await renderProxyList();

  if (added && !failed.length) showToast(added === 1 ? tr('Added {0} proxy', added) : tr('Added {0} proxies', added), 'success');
  else if (added && failed.length) showToast(`Added ${added}, could not parse ${failed.length}`, 'error');
  else showToast('Could not parse that proxy — expected host:port:user:pass', 'error');
}

async function proxyCheck(id) {
  const proxy = proxiesCache.find((p) => p.id === id);
  if (!proxy || proxyChecking.has(id)) return;

  proxyChecking.add(id);
  paintProxyList();
  try {
    const res = await window.api.checkProxy({
      type: proxy.type, host: proxy.host, port: proxy.port,
      username: proxy.username, password: proxy.password,
    });
    const patch = res?.success
      ? { last_check_status: 'ok', last_check_ip: res.ip || '', last_check_country: res.country || '', last_check_country_code: res.countryCode || '', last_check_error: '', last_check_at: utcStamp() }
      : { last_check_status: 'fail', last_check_ip: '', last_check_country: '', last_check_country_code: '', last_check_error: res?.error || 'Proxy check failed', last_check_at: utcStamp() };
    await window.api.updateProxy(id, patch);
    Object.assign(proxy, patch);
    return res?.success === true;
  } catch (err) {
    showToast(`Check failed: ${err.message || 'unknown error'}`, 'error');
    return false;
  } finally {
    proxyChecking.delete(id);
    paintProxyList();
  }
}

async function proxyCheckAll() {
  const btn = document.getElementById('btn-proxy-check-all');
  if (btn) btn.disabled = true;
  // Sequential on purpose: firing every proxy at once makes slow providers time out.
  let ok = 0;
  const all = [...proxiesCache];
  for (const [i, p] of all.entries()) {
    if (btn) btn.innerHTML = `<span class="spinner"></span><span>${i + 1} / ${all.length}</span>`;
    if (await proxyCheck(p.id)) ok += 1;
  }
  if (btn) { btn.disabled = false; btn.textContent = 'Check all'; }
  showToast(`${ok} of ${proxiesCache.length} proxies working`, ok === proxiesCache.length ? 'success' : 'error');
}

function proxyRotate(id) {
  const proxy = proxiesCache.find((p) => p.id === id);
  if (proxy?.ip_change_link) void window.api.openExternal(proxy.ip_change_link);
}

function proxyRename(id) {
  const proxy = proxiesCache.find((p) => p.id === id);
  const hostEl = document.querySelector(`.proxy-row[data-id="${id}"] .proxy-host`);
  if (!proxy || !hostEl || hostEl.querySelector('input')) return;

  // Imported proxies store name = host, which is not a real label — start from blank
  // so the field does not invite the address to be typed twice.
  const current = (proxy.name && proxy.name !== proxy.host && proxy.name !== proxyLabel(proxy)) ? proxy.name : '';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'proxy-name-input';
  input.value = current;
  input.placeholder = 'Proxy name';
  input.maxLength = 60;
  hostEl.querySelector('.proxy-name')?.remove();
  hostEl.appendChild(input);
  input.focus();
  input.select();

  let settled = false;
  const commit = async (save) => {
    if (settled) return;
    settled = true;
    const next = input.value.trim();
    if (save && next !== current) {
      await window.api.updateProxy(id, { name: next });
      proxy.name = next;
    }
    paintProxyList();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); void commit(true); }
    else if (e.key === 'Escape') { e.preventDefault(); void commit(false); }
  });
  input.addEventListener('blur', () => void commit(true));
}

function proxyShowProfiles(id) {
  const proxy = proxiesCache.find((p) => p.id === id);
  const users = proxyUsageCache[id] || [];
  if (!proxy || !users.length) return;
  document.getElementById('proxy-usage-title').textContent =
    (users.length === 1 ? tr('{0} profile on {1}', 1, proxyLabel(proxy)) : tr('{0} profiles on {1}', users.length, proxyLabel(proxy)));
  document.getElementById('proxy-usage-list').innerHTML =
    users.slice().sort((a, b) => a.localeCompare(b))
      .map((n) => `<div class="proxy-usage-item">${escapeHtml(n)}</div>`).join('');
  document.getElementById('proxy-usage-modal').style.display = 'flex';
}

function proxyUsageClose() {
  const modal = document.getElementById('proxy-usage-modal');
  if (modal) modal.style.display = 'none';
}

function proxyEdit(id) {
  const proxy = proxiesCache.find((p) => p.id === id);
  if (!proxy) return;
  document.getElementById('proxy-edit-id').value = String(id);
  document.getElementById('proxy-edit-name').value = proxy.name || '';
  document.getElementById('proxy-edit-type').value = proxy.type || 'http';
  document.getElementById('proxy-edit-value').value = proxy.username
    ? `${proxy.host}:${proxy.port}:${proxy.username}:${proxy.password || ''}`
    : `${proxy.host}:${proxy.port}`;
  document.getElementById('proxy-edit-rotate').value = proxy.ip_change_link || '';
  const errEl = document.getElementById('proxy-edit-error');
  if (errEl) errEl.style.display = 'none';
  document.getElementById('proxy-edit-modal').style.display = 'flex';
}

function proxyEditClose() {
  const modal = document.getElementById('proxy-edit-modal');
  if (modal) modal.style.display = 'none';
}

async function proxyEditSave() {
  const id = Number(document.getElementById('proxy-edit-id').value);
  const errEl = document.getElementById('proxy-edit-error');
  const parsed = parseProxyInput(
    document.getElementById('proxy-edit-value').value,
    document.getElementById('proxy-edit-type').value
  );
  if (!parsed || !parsed.host || !parsed.port) {
    if (errEl) { errEl.textContent = 'Expected host:port:user:pass'; errEl.style.display = 'block'; }
    return;
  }
  // Connection details changed, so the stored verdict no longer describes this proxy.
  await window.api.updateProxy(id, {
    ...parsed,
    name: document.getElementById('proxy-edit-name').value.trim(),
    ip_change_link: document.getElementById('proxy-edit-rotate').value.trim(),
    last_check_status: '', last_check_ip: '', last_check_country: '', last_check_error: '', last_check_at: '',
  });
  proxyEditClose();
  await renderProxyList();
  showToast('Proxy saved', 'success');
}

async function proxyDelete(id) {
  const proxy = proxiesCache.find((p) => p.id === id);
  if (!proxy) return;
  const used = (proxyUsageCache[id] || []).length;
  const warn = used
    ? tr(used === 1 ? '{0} is used by {1} profile. They will be left without a proxy. Delete anyway?' : '{0} is used by {1} profiles. They will be left without a proxy. Delete anyway?', proxyLabel(proxy), used)
    : `Delete proxy ${proxyLabel(proxy)}?`;
  if (!window.confirm(warn)) return;
  await window.api.deleteProxy(id);
  await renderProxyList();
  showToast('Proxy deleted', 'success');
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('btn-proxy-add')?.addEventListener('click', () => void addProxiesFromInput());
  const addField = document.getElementById('proxy-add-value');
  // Grow to fit a pasted list, then snap back once it is submitted.
  const autoGrow = () => {
    if (!addField) return;
    addField.style.height = 'auto';
    addField.style.height = `${Math.min(addField.scrollHeight, 160)}px`;
  };
  addField?.addEventListener('input', autoGrow);
  addField?.addEventListener('paste', () => setTimeout(autoGrow, 0));
  window.__proxyAddAutoGrow = autoGrow;
  document.getElementById('proxy-add-value')?.addEventListener('keydown', (e) => {
    // Enter submits, Shift+Enter keeps building a multi-line list.
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void addProxiesFromInput(); }
  });
  document.getElementById('proxy-search')?.addEventListener('input', (e) => {
    proxySearchTerm = e.target.value || '';
    paintProxyList();
  });
  document.getElementById('btn-proxy-check-all')?.addEventListener('click', () => void proxyCheckAll());
  document.getElementById('btn-proxy-edit-save')?.addEventListener('click', () => void proxyEditSave());
  document.getElementById('btn-proxy-edit-cancel')?.addEventListener('click', proxyEditClose);
  document.getElementById('btn-proxy-usage-close')?.addEventListener('click', proxyUsageClose);
});

window.proxyCheck = proxyCheck;
window.proxyEdit = proxyEdit;
window.proxyDelete = proxyDelete;
window.proxyRotate = proxyRotate;
window.proxyShowProfiles = proxyShowProfiles;
window.proxyRename = proxyRename;

// ===== EXTENSIONS =====
// Read-only over the shared store: adding an extension means installing it inside a
// launched profile, because the store also carries Chrome's MAC-signed settings.
let extensionsCache = [];
let extensionSearchTerm = '';

const ICON_FOLDER = svgIcon('<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/>');

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

async function renderExtensionList() {
  const listEl = document.getElementById('ext-list');
  if (!listEl) return;
  try {
    extensionsCache = (await window.api.getExtensions()) || [];
  } catch (err) {
    listEl.innerHTML = `<div class="empty-state visible"><p>Could not read extensions: ${escapeHtml(err.message || 'unknown error')}</p></div>`;
    return;
  }
  paintExtensionList();
}

function paintExtensionList() {
  const listEl = document.getElementById('ext-list');
  const countEl = document.getElementById('ext-count');
  if (!listEl) return;

  const term = extensionSearchTerm.trim().toLowerCase();
  const rows = term
    ? extensionsCache.filter((e) => `${e.name} ${e.id} ${e.description}`.toLowerCase().includes(term))
    : extensionsCache;

  if (countEl) {
    countEl.textContent = term
      ? `${rows.length} of ${extensionsCache.length}`
      : (extensionsCache.length === 1 ? tr('{0} extension', 1) : tr('{0} extensions', extensionsCache.length));
  }

  if (!rows.length) {
    listEl.innerHTML = extensionsCache.length
      ? '<div class="empty-state visible"><p>Nothing matches that search.</p></div>'
      : `<div class="empty-state visible"><p>No shared extensions yet.<br />
           Launch a profile, install an extension from the Chrome Web Store, then close the
           profile — it will show up here.</p></div>`;
    return;
  }

  listEl.innerHTML = rows.map((e) => {
    const meta = [e.id];
    if (e.sizeBytes) meta.push(formatBytes(e.sizeBytes));
    if (e.manifestVersion) meta.push(`MV${e.manifestVersion}`);
    if (e.addedAt) meta.push(`added ${escapeHtml(formatTime(e.addedAt.slice(0, 19).replace('T', ' ')))}`);

    const badge = e.enabled === false
      ? '<span class="ext-badge off">disabled in Chrome</span>'
      : (!e.hasSettings ? '<span class="ext-badge warn">files only</span>' : '');
    const sourceBadge = e.source === 'folder'
      ? '<span class="ext-badge folder">from folder</span>'
      : '';

    return `
      <div class="ext-row">
        ${e.icon
          ? `<img class="ext-icon" src="${e.icon}" alt="" />`
          : '<div class="ext-icon placeholder"></div>'}
        <div class="ext-main">
          <div class="ext-title">${escapeHtml(e.name)}${e.version ? `<span class="ext-version">v${escapeHtml(e.version)}</span>` : ''}${sourceBadge}${badge}</div>
          ${e.description ? `<div class="ext-desc">${escapeHtml(e.description)}</div>` : ''}
          <div class="ext-meta">${meta.map(escapeHtml).join(' · ')}</div>
        </div>
        <div class="proxy-actions">
          <button class="icon-btn" title="Show files" onclick="extensionReveal('${e.id}','${e.source}')">${ICON_FOLDER}</button>
          <button class="icon-btn btn-delete" title="Remove from shared store" onclick="extensionRemove('${e.id}','${e.source}')">${ICON_TRASH}</button>
        </div>
      </div>`;
  }).join('');
}

async function extensionReveal(id, source) {
  const res = await window.api.revealExtension(id, source);
  if (!res?.success) showToast(res?.error || 'Could not open the folder', 'error');
}

async function extensionRemove(id, source) {
  const ext = extensionsCache.find((e) => e.id === id && e.source === source);
  if (!ext) return;
  // Profiles that already have it keep it — Chrome owns those copies, not this store.
  const warning = source === 'folder'
    ? `Remove "${ext.name}" from your extensions?\n\nThe copy in Anty's library is deleted; the folder you added it from is untouched.`
    : `Remove "${ext.name}" from the shared store?\n\nProfiles you open from now on will no longer receive it. Profiles that already have it installed keep it until you remove it there.`;
  if (!window.confirm(warning)) return;
  const res = await window.api.removeExtension(id, source);
  if (!res?.success) {
    showToast(res?.error || 'Could not remove the extension', 'error');
    return;
  }
  await renderExtensionList();
  showToast(`Removed ${ext.name}`, 'success');
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('ext-search')?.addEventListener('input', (e) => {
    extensionSearchTerm = e.target.value || '';
    paintExtensionList();
  });
  document.getElementById('btn-ext-refresh')?.addEventListener('click', () => void renderExtensionList());
  document.getElementById('btn-ext-add')?.addEventListener('click', async () => {
    const res = await window.api.addExtensionFolder();
    if (res?.canceled) return;
    if (!res?.success) { showToast(res?.error || 'Could not add that folder', 'error'); return; }
    await renderExtensionList();
    showToast(tr('Added {0}', res.extension?.name || tr('extension')), 'success');
  });
});

window.extensionReveal = extensionReveal;
window.extensionRemove = extensionRemove;
