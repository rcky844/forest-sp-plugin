// Super Productivity <-> Forest time sync.
//
// Uses the Forest API with OAuth Bearer access tokens, refreshed through the
// token endpoint. Requests run through PluginAPI so the integration can run
// inside Super Productivity.
//
// Flow: a parent task is tracked in Super Productivity -> the task is
// completed -> a Forest tree is planted for the time tracked on that task.
// Completing the same task again only plants the extra time tracked since the
// last sync. Subtasks are not synced; only their parent task is.

const FOREST_API = 'https://c88fef96.forestapp.cc/api/v1';
const FOREST_AUTH = 'https://auth.seekrtech.com';
const SETTINGS_KEY = 'settings';
const PLANTS_KEY = 'plants';
const REMEMBER_TOKEN_SECRET = 'rememberToken';
const REFRESH_TOKEN_SECRET = 'refreshToken';

let accessToken = null;
let refreshInFlight = null;
const DEFAULT_TREE_TYPE_GID = 114; // Wishing Flower, as in forest-app_api
const MAX_PLANT_MINUTES = 180;

const DEFAULT_SETTINGS = {
  autoPlantOnComplete: true,
  minMinutes: 1,
  tagId: 0,
  treeTypeGid: DEFAULT_TREE_TYPE_GID,
  includeTaskTitle: true,
};

let settings = { ...DEFAULT_SETTINGS };
let settingsReady = Promise.resolve();
const inFlight = new Set();

const logError = (...args) => {
  if (PluginAPI.log && typeof PluginAPI.log.err === 'function') {
    PluginAPI.log.err('[Forest]', ...args);
  } else {
    console.error('[Forest]', ...args);
  }
};

const snack = (msg, type = 'INFO') =>
  PluginAPI.showSnack({ msg, type, ico: 'park' });

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);

const clampInt = (value, min, max, fallback) => {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};

function normalizeSettings(stored) {
  const value = stored && typeof stored === 'object' ? stored : {};
  return {
    autoPlantOnComplete: value.autoPlantOnComplete !== false,
    minMinutes: clampInt(value.minMinutes ?? DEFAULT_SETTINGS.minMinutes, 1, 600, 1),
    tagId: clampInt(value.tagId ?? DEFAULT_SETTINGS.tagId, 0, 100000, 0),
    treeTypeGid: clampInt(
      value.treeTypeGid ?? DEFAULT_TREE_TYPE_GID,
      0,
      100000,
      DEFAULT_TREE_TYPE_GID,
    ),
    includeTaskTitle: value.includeTaskTitle !== false,
  };
}

async function loadSettings() {
  try {
    const raw = await PluginAPI.loadSyncedData(SETTINGS_KEY);
    settings = normalizeSettings(raw ? JSON.parse(raw) : {});
  } catch (error) {
    logError('Could not load settings:', error);
    settings = { ...DEFAULT_SETTINGS };
  }
}

async function readPlants() {
  try {
    const raw = await PluginAPI.loadSyncedData(PLANTS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    logError('Could not load synced plant record:', error);
    return {};
  }
}

function writePlants(plants) {
  return PluginAPI.persistDataSynced(JSON.stringify(plants), PLANTS_KEY);
}

const getRememberToken = () =>
  typeof PluginAPI.getSecret === 'function'
    ? PluginAPI.getSecret(REMEMBER_TOKEN_SECRET)
    : Promise.resolve(null);

const getRefreshToken = () =>
  typeof PluginAPI.getSecret === 'function'
    ? PluginAPI.getSecret(REFRESH_TOKEN_SECRET)
    : Promise.resolve(null);

// Desktop uses Node because the host may strip auth headers from renderer
// requests. Remember-token cookies are preferred; OAuth Bearer auth is fallback.
const NODE_REQUEST = `
  const [url, method, headers, body] = args;
  const https = require('https');
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const requestHeaders = Object.assign({}, headers);
    if (payload !== null) requestHeaders['Content-Length'] = Buffer.byteLength(payload);
    const req = https.request(url, { method: method, headers: requestHeaders }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let data = text;
        try { data = text ? JSON.parse(text) : null; } catch (e) { /* keep text */ }
        const status = res.statusCode || 0;
        resolve({ status: status, ok: status >= 200 && status < 300, data: data });
      });
    });
    req.on('error', (error) => reject(error));
    if (payload !== null) req.write(payload);
    req.end();
  });
`;

function shortError(error) {
  const message = error instanceof Error ? error.message : String(error ?? 'Unknown error');
  return message.replace(/\s+/g, ' ').slice(0, 180);
}

function apiError(data) {
  if (typeof data === 'string' && data) return data.slice(0, 180);
  if (data && typeof data === 'object') {
    const value = data.error ?? data.message ?? data.errors;
    if (value !== undefined && value !== null) {
      return String(typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 180);
    }
    return JSON.stringify(data).slice(0, 180);
  }
  return 'no response body';
}

function requestError(message, status = 0) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function authHeaders(credentials) {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (credentials.type === 'remember') {
    headers.Cookie = `remember_token=${credentials.token}`;
  } else {
    headers.Authorization = `Bearer ${credentials.token}`;
  }
  return headers;
}

async function resolveForestCredentials(overrides) {
  const rememberToken = overrides && Object.hasOwn(overrides, 'rememberToken')
    ? overrides.rememberToken
    : await getRememberToken();
  if (rememberToken) return { type: 'remember', token: rememberToken };

  const refreshToken = overrides && Object.hasOwn(overrides, 'refreshToken')
    ? overrides.refreshToken
    : await getRefreshToken();
  if (!refreshToken) {
    throw requestError('Enter a Forest remember token or OAuth refresh token in plugin settings');
  }
  return { type: 'oauth', token: await resolveAccessToken(refreshToken) };
}

async function requestJson(url, method, body, headers) {
  if (PluginAPI.cfg?.platform === 'desktop' && typeof PluginAPI.executeNodeScript === 'function') {
    const result = await PluginAPI.executeNodeScript({
      script: NODE_REQUEST,
      args: [url, method, headers, body ?? null],
      timeout: 20000,
    });
    if (!result.success) {
      throw requestError(shortError(result.error || 'Node execution failed'));
    }
    const response = result.result || {};
    if (!response.ok) {
      throw requestError(
        `HTTP ${response.status}: ${apiError(response.data)}`,
        response.status,
      );
    }
    return response.data;
  }

  if (typeof PluginAPI.request !== 'function') {
    throw requestError('This Super Productivity version cannot make plugin HTTP requests');
  }
  try {
    return await PluginAPI.request(url, {
      method,
      body: body ?? undefined,
      headers,
      timeout: 20000,
    });
  } catch (error) {
    const status = error?.status ?? error?.error?.status ?? 0;
    throw requestError(`HTTP ${status || ''}: ${shortError(error)}`.trim(), status);
  }
}

async function refreshAccessToken(refreshToken) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const data = await requestJson(
      `${FOREST_AUTH}/oauth/tokens`,
      'POST',
      { grant_type: 'refresh_token', refresh_token: refreshToken },
      { Accept: 'application/json', 'Content-Type': 'application/json' },
    );
    if (!data || typeof data.access_token !== 'string' || !data.access_token) {
      throw requestError('Forest OAuth did not return an access token');
    }
    accessToken = data.access_token;
    return accessToken;
  })().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function resolveAccessToken(refreshTokenOverride, forceRefresh = false) {
  if (!forceRefresh && !refreshTokenOverride && accessToken) return accessToken;
  const refreshToken = refreshTokenOverride || (await getRefreshToken());
  if (!refreshToken) throw requestError('Enter a Forest OAuth refresh token in plugin settings');
  return refreshAccessToken(refreshToken);
}

async function forestRequest(method, path, body, credentialOverrides) {
  const url = FOREST_API + path;
  const credentials = await resolveForestCredentials(credentialOverrides);
  try {
    return await requestJson(url, method, body, authHeaders(credentials));
  } catch (error) {
    if (error.status !== 401 && error.status !== 403) throw error;

    if (credentials.type === 'remember') {
      const refreshToken = credentialOverrides && Object.hasOwn(credentialOverrides, 'refreshToken')
        ? credentialOverrides.refreshToken
        : await getRefreshToken();
      if (!refreshToken) throw error;
      const fallback = {
        type: 'oauth',
        token: await resolveAccessToken(refreshToken, true),
      };
      return requestJson(url, method, body, authHeaders(fallback));
    }

    const refreshToken = credentialOverrides && Object.hasOwn(credentialOverrides, 'refreshToken')
      ? credentialOverrides.refreshToken
      : await getRefreshToken();
    const retry = {
      type: 'oauth',
      token: await resolveAccessToken(refreshToken, true),
    };
    return requestJson(url, method, body, authHeaders(retry));
  }
}

async function testConnection(credentials) {
  const plants = await forestRequest('GET', '/plants', null, credentials);
  if (!Array.isArray(plants) && !plants) {
    throw new Error('Unexpected response from Forest');
  }
}

// Payload is the JS equivalent of forest_app.models.Plant.to_dict().
function buildPlant(durationMinutes, endTime, task) {
  const startMs = new Date(endTime).getTime() - durationMinutes * 60000;
  const endMs = new Date(endTime).getTime();
  return {
    plant: {
      start_time: new Date(startMs).toISOString(),
      end_time: new Date(endMs).toISOString(),
      note: settings.includeTaskTitle ? String(task.title ?? '').slice(0, 200) : '',
      tag: settings.tagId,
      tree_type_gid: settings.treeTypeGid,
      is_success: true,
      // forest-app_api sets updated_at to one second after end_time.
      updated_at: new Date(endMs + 1000).toISOString(),
      trees: [
        {
          is_dead: false,
          phase: 4,
          tree_type: settings.treeTypeGid,
          created_at: null,
          updated_at: null,
        },
      ],
    },
  };
}

async function plantForTrackedTime(task, { manual = false } = {}) {
  await settingsReady;

  if (!manual && !settings.autoPlantOnComplete) return;
  if (!task || typeof task.timeSpent !== 'number') return;

  // Super Productivity already folds subtask time into the parent's timeSpent.
  // Planting for subtasks as well would double-count that time in Forest.
  if (task.parentId) {
    if (manual) {
      snack('Only parent tasks are synced to Forest, not tasks inside them.', 'INFO');
    }
    return;
  }

  const rememberToken = await getRememberToken();
  const refreshToken = await getRefreshToken();
  if (!rememberToken && !refreshToken) {
    snack('Open Forest settings and enter a Forest token first.', 'WARNING');
    return;
  }

  const lock = `${task.id}:${task.timeSpent}`;
  if (inFlight.has(lock)) return;
  inFlight.add(lock);

  try {
    const plants = await readPlants();
    const alreadySyncedMs = Number(plants[task.id]) || 0;
    const unsyncedMs = task.timeSpent - alreadySyncedMs;
    const minMs = Math.max(1, settings.minMinutes) * 60000;

    if (unsyncedMs < minMs) {
      if (manual) {
        snack(`Less than ${settings.minMinutes} minute(s) of new time on this task.`, 'INFO');
      }
      return;
    }

    const minutes = Math.max(1, Math.round(unsyncedMs / 60000));
    const doneOn = typeof task.doneOn === 'number' && task.doneOn > 0 ? task.doneOn : Date.now();
    const endTime = Math.min(doneOn, Date.now());
    const plantCount = Math.ceil(minutes / MAX_PLANT_MINUTES);
    let plantedMinutes = 0;

    while (plantedMinutes < minutes) {
      const duration = Math.min(MAX_PLANT_MINUTES, minutes - plantedMinutes);
      const remainingMinutes = minutes - plantedMinutes - duration;
      const chunkEndTime = endTime - remainingMinutes * 60000;
      await forestRequest('POST', '/plants', buildPlant(duration, chunkEndTime, task));
      plantedMinutes += duration;

      // Save each completed chunk so a later failure resumes with only the
      // unsynced remainder rather than planting successful chunks twice.
      if (plantedMinutes < minutes) {
        plants[task.id] = alreadySyncedMs + plantedMinutes * 60000;
        await writePlants(plants);
      }
    }

    plants[task.id] = task.timeSpent;
    await writePlants(plants);
    if (plantCount === 1) {
      snack(`Planted a ${minutes}-minute Forest tree.`, 'SUCCESS');
    } else {
      snack(`Planted ${plantCount} Forest trees (${minutes} minutes total).`, 'SUCCESS');
    }
  } catch (error) {
    logError('Planting failed:', error);
    snack(`Forest sync failed: ${shortError(error)}`, 'ERROR');
  } finally {
    inFlight.delete(lock);
  }
}

let cleanupSettingsDialog = () => {};
let treeLoadId = 0;
let tagLoadId = 0;

function treeEntries(data, selectedGid) {
  const entries = [];
  const seen = new Set();
  for (const item of Array.isArray(data) ? data : []) {
    const gid = Number(item?.gid ?? item?.id);
    if (!Number.isFinite(gid) || seen.has(gid)) continue;
    seen.add(gid);
    entries.push({ gid, title: String(item?.title ?? item?.name ?? `Tree ${gid}`) });
  }
  const selected = Number(selectedGid);
  if (Number.isFinite(selected) && !seen.has(selected)) {
    entries.unshift({ gid: selected, title: 'Current tree' });
  }
  if (entries.length === 0) {
    entries.push({ gid: DEFAULT_TREE_TYPE_GID, title: 'Wishing Flower' });
  }
  return entries;
}

function setTreeOptions(data, selectedGid, status) {
  const select = document.getElementById('forest-tree');
  if (!select) return;
  const entries = treeEntries(data, selectedGid);
  select.replaceChildren(
    ...entries.map(({ gid, title }) => {
      const option = document.createElement('option');
      option.value = String(gid);
      option.textContent = `${title} (GID ${gid})`;
      if (gid === Number(selectedGid)) option.selected = true;
      return option;
    }),
  );
  const hint = document.getElementById('forest-tree-hint');
  if (hint) hint.textContent = status || `${entries.length} unlocked tree(s) loaded.`;
}

function tagEntries(data, selectedTagId) {
  const entries = [{ tagId: 0, title: 'None', deleted: false }];
  const seen = new Set([0]);
  for (const item of Array.isArray(data?.tags) ? data.tags : []) {
    const tagId = Number(item?.tag_id);
    if (!Number.isSafeInteger(tagId) || tagId <= 0 || seen.has(tagId)) continue;
    seen.add(tagId);
    entries.push({
      tagId,
      title: String(item?.title ?? `Tag ${tagId}`),
      deleted: item?.deleted === true,
    });
  }
  const selected = Number(selectedTagId);
  if (Number.isSafeInteger(selected) && selected > 0 && !seen.has(selected)) {
    entries.unshift({ tagId: selected, title: 'Current tag', deleted: false });
  }
  return entries;
}

function setTagOptions(data, selectedTagId, status) {
  const select = document.getElementById('forest-tag');
  if (!select) return;
  const entries = tagEntries(data, selectedTagId);
  select.replaceChildren(
    ...entries.map(({ tagId, title, deleted }) => {
      const option = document.createElement('option');
      option.value = String(tagId);
      option.textContent = `${title} (ID ${tagId}${deleted ? ', deleted' : ''})`;
      if (tagId === Number(selectedTagId)) option.selected = true;
      return option;
    }),
  );
  const hint = document.getElementById('forest-tag-hint');
  if (hint) hint.textContent = status || `${entries.length - 1} Forest tag(s) loaded.`;
}

async function loadTagOptions(credentials, selectedTagId) {
  const requestId = ++tagLoadId;
  if (!credentials?.rememberToken && !credentials?.refreshToken) {
    setTagOptions(null, selectedTagId, 'Enter a Forest token above to load tags.');
    return;
  }
  setTagOptions(null, selectedTagId, 'Loading Forest tags…');
  try {
    const result = await forestRequest('GET', '/tags', null, credentials);
    if (requestId !== tagLoadId) return;
    const tags = Array.isArray(result?.tags) ? result.tags : [];
    const count = tags.filter((item) => {
      const tagId = Number(item?.tag_id);
      return Number.isSafeInteger(tagId) && tagId > 0;
    }).length;
    setTagOptions(result, selectedTagId, `${count} Forest tag(s) loaded.`);
  } catch (error) {
    if (requestId !== tagLoadId) return;
    logError('Could not load Forest tags:', error);
    setTagOptions(null, selectedTagId, `Could not load tags: ${shortError(error)}`);
  }
}

async function loadTreeOptions(credentials, selectedGid) {
  const requestId = ++treeLoadId;
  if (!credentials?.rememberToken && !credentials?.refreshToken) {
    setTreeOptions([], selectedGid, 'Enter a Forest token above to load unlocked trees.');
    return;
  }
  setTreeOptions([], selectedGid, 'Loading unlocked trees…');
  try {
    const trees = await forestRequest('GET', '/tree_types/unlocked', null, credentials);
    if (requestId !== treeLoadId) return;
    const count = Array.isArray(trees) ? trees.length : 0;
    setTreeOptions(trees, selectedGid, `${count} unlocked tree(s) loaded.`);
  } catch (error) {
    if (requestId !== treeLoadId) return;
    logError('Could not load unlocked trees:', error);
    setTreeOptions([], selectedGid, `Could not load trees: ${shortError(error)}`);
  }
}

function formValues() {
  const value = (id) => {
    const element = document.getElementById(id);
    return element ? String(element.value ?? '').trim() : '';
  };
  const checked = (id) => {
    const element = document.getElementById(id);
    return !!element && !!element.checked;
  };
  const customTree = value('forest-tree-custom');
  return {
    rememberToken: value('forest-remember-token'),
    refreshToken: value('forest-refresh-token'),
    autoPlantOnComplete: checked('forest-auto'),
    minMinutes: clampInt(value('forest-min'), 1, 600, 1),
    tagId: clampInt(value('forest-tag'), 0, 100000, 0),
    treeTypeGid: customTree
      ? clampInt(customTree, 0, 100000, DEFAULT_TREE_TYPE_GID)
      : clampInt(value('forest-tree'), 0, 100000, DEFAULT_TREE_TYPE_GID),
    includeTaskTitle: checked('forest-title'),
  };
}

async function saveForm() {
  const values = formValues();
  await settingsReady;

  if (values.rememberToken || values.refreshToken) {
    if (typeof PluginAPI.setSecret !== 'function') {
      throw new Error('This Super Productivity version cannot store secrets');
    }
  }
  if (values.rememberToken) {
    await PluginAPI.setSecret(REMEMBER_TOKEN_SECRET, values.rememberToken);
  } else if (typeof PluginAPI.deleteSecret === 'function') {
    await PluginAPI.deleteSecret(REMEMBER_TOKEN_SECRET);
  }
  if (values.refreshToken) {
    await PluginAPI.setSecret(REFRESH_TOKEN_SECRET, values.refreshToken);
  } else if (typeof PluginAPI.deleteSecret === 'function') {
    await PluginAPI.deleteSecret(REFRESH_TOKEN_SECRET);
  }
  accessToken = null;

  settings = {
    autoPlantOnComplete: values.autoPlantOnComplete,
    minMinutes: values.minMinutes,
    tagId: values.tagId,
    treeTypeGid: values.treeTypeGid,
    includeTaskTitle: values.includeTaskTitle,
  };
  await PluginAPI.persistDataSynced(JSON.stringify(settings), SETTINGS_KEY);
  snack('Forest settings saved.', 'SUCCESS');
}

async function openSettings() {
  cleanupSettingsDialog();
  await settingsReady;
  const [rememberToken, refreshToken] = await Promise.all([
    getRememberToken(),
    getRefreshToken(),
  ]);

  const dialogPromise = PluginAPI.openDialog({
    title: 'Forest integration',
    htmlContent: `
      <p>When a task is completed, plant a Forest tree for the time tracked on it.</p>
      <div class="field">
        <label for="forest-remember-token">Forest remember token (preferred)</label>
        <input id="forest-remember-token" type="password" autocomplete="off" value="${escapeHtml(rememberToken || '')}" style="width: 100%" />
        <p>Used as the <code>remember_token</code> cookie. Stored on this device only. Leave blank to remove it.</p>
      </div>
      <div class="field">
        <label for="forest-refresh-token">Forest OAuth refresh token (fallback)</label>
        <input id="forest-refresh-token" type="password" autocomplete="off" value="${escapeHtml(refreshToken || '')}" style="width: 100%" />
        <p>Sent as <code>refresh_token</code> to obtain an OAuth access token if no remember token is set, or if the remember-token request is rejected. Stored on this device only.</p>
      </div>
      <div class="field">
        <label for="forest-min">Minimum new tracked time (minutes)</label>
        <input id="forest-min" type="number" min="1" max="600" value="${settings.minMinutes}" />
      </div>
      <div class="field">
        <label for="forest-tag">Forest tag</label>
        <select id="forest-tag" style="width: 100%">
          <option value="${settings.tagId}">Loading Forest tags…</option>
        </select>
        <p id="forest-tag-hint">${rememberToken || refreshToken ? 'Loading Forest tags…' : 'Enter a Forest token above to load tags.'}</p>
      </div>
      <div class="field">
        <label for="forest-tree">Unlocked tree</label>
        <select id="forest-tree" style="width: 100%">
          <option value="${settings.treeTypeGid}">Current tree (GID ${settings.treeTypeGid})</option>
        </select>
        <p id="forest-tree-hint">${rememberToken || refreshToken ? 'Loading unlocked trees…' : 'Enter a Forest token above to load unlocked trees.'}</p>
      </div>
      <div class="field">
        <label for="forest-tree-custom">Custom tree GID (optional override)</label>
        <input id="forest-tree-custom" type="number" min="0" max="100000" placeholder="${DEFAULT_TREE_TYPE_GID}" />
      </div>
      <div class="field">
        <label for="forest-auto"><input id="forest-auto" type="checkbox" ${settings.autoPlantOnComplete ? 'checked' : ''} /> Plant automatically when a task is completed</label>
      </div>
      <div class="field">
        <label for="forest-title"><input id="forest-title" type="checkbox" ${settings.includeTaskTitle ? 'checked' : ''} /> Use the task title as the Forest tree note</label>
      </div>
    `,
    buttons: [
      { label: 'Cancel' },
      {
        label: 'Test connection',
        onClick: async () => {
          const values = formValues();
          try {
            await testConnection({
              rememberToken: values.rememberToken,
              refreshToken: values.refreshToken,
            });
            snack('Forest connection works.', 'SUCCESS');
          } catch (error) {
            logError('Connection test failed:', error);
            snack(`Forest connection failed: ${shortError(error)}`, 'ERROR');
          }
        },
      },
      {
        label: 'Save',
        color: 'primary',
        raised: true,
        onClick: async () => {
          try {
            await saveForm();
          } catch (error) {
            logError('Saving settings failed:', error);
            snack(`Could not save settings: ${shortError(error)}`, 'ERROR');
          }
        },
      },
    ],
  });

  // The dialog DOM is shared with plugin.js, so we can refresh the picker when
  // the token changes without closing the dialog.
  const onTokenChange = () => {
    const rememberInput = document.getElementById('forest-remember-token');
    const refreshInput = document.getElementById('forest-refresh-token');
    const select = document.getElementById('forest-tree');
    const tagSelect = document.getElementById('forest-tag');
    const credentials = {
      rememberToken: rememberInput ? String(rememberInput.value ?? '').trim() : '',
      refreshToken: refreshInput ? String(refreshInput.value ?? '').trim() : '',
    };
    void loadTreeOptions(
      credentials,
      select ? select.value : settings.treeTypeGid,
    );
    void loadTagOptions(
      credentials,
      tagSelect ? tagSelect.value : settings.tagId,
    );
  };
  const attach = () => {
    const rememberInput = document.getElementById('forest-remember-token');
    const refreshInput = document.getElementById('forest-refresh-token');
    if (rememberInput) rememberInput.addEventListener('change', onTokenChange);
    if (refreshInput) refreshInput.addEventListener('change', onTokenChange);
    const credentials = { rememberToken, refreshToken };
    void loadTreeOptions(credentials, settings.treeTypeGid);
    void loadTagOptions(credentials, settings.tagId);
  };
  cleanupSettingsDialog = () => {
    const rememberInput = document.getElementById('forest-remember-token');
    const refreshInput = document.getElementById('forest-refresh-token');
    if (rememberInput) rememberInput.removeEventListener('change', onTokenChange);
    if (refreshInput) refreshInput.removeEventListener('change', onTokenChange);
    cleanupSettingsDialog = () => {};
  };
  setTimeout(attach, 0);

  try {
    await dialogPromise;
  } finally {
    cleanupSettingsDialog();
  }
}

async function findTask(taskId) {
  const tasks = await PluginAPI.getTasks();
  return tasks.find((task) => task.id === taskId) || null;
}

// Register UI and hooks.
PluginAPI.registerHeaderButton({
  label: 'Forest settings',
  icon: 'park',
  onClick: () => {
    void openSettings();
  },
});

PluginAPI.registerHook(PluginAPI.Hooks.TASK_COMPLETE, async ({ taskId, task }) => {
  await settingsReady;
  if (!settings.autoPlantOnComplete) return;
  const completed = task || (taskId ? await findTask(taskId) : null);
  await plantForTrackedTime(completed);
});

if (typeof PluginAPI.registerTaskContextMenuEntry === 'function') {
  PluginAPI.registerTaskContextMenuEntry({
    id: 'forest-plant-tree',
    label: 'Plant tree in Forest',
    icon: 'park',
    showFor: ['TASK'],
    onClick: async ({ taskId }) => {
      const task = await findTask(taskId);
      await plantForTrackedTime(task, { manual: true });
    },
  });
}

// Load persisted settings once the host is ready. Hooks fall back to defaults
// if they fire before this finishes.
const initialize = () => {
  settingsReady = loadSettings();
  return settingsReady;
};
if (typeof PluginAPI.onReady === 'function') {
  PluginAPI.onReady(initialize);
} else {
  initialize();
}

if (typeof PluginAPI.onUnload === 'function') {
  PluginAPI.onUnload(() => {
    cleanupSettingsDialog();
  });
}
