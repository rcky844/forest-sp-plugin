// Super Productivity <-> Forest time sync.
//
// Mirrors forest-app_api/forest_app/client.py: the same unofficial Forest
// endpoints, request body and remember_token cookie, implemented with the
// PluginAPI so it can run inside Super Productivity.
//
// Flow: a task is tracked in Super Productivity -> the task is completed ->
// a Forest tree is planted for the time tracked on that task. Completing the
// same task again only plants the extra time tracked since the last sync.

const FOREST_API = 'https://c88fef96.forestapp.cc/api/v1';
const EXTENSION_ORIGIN = 'chrome-extension://kjacjjdnoddnpbbcjilcajfhhbdhkpgk';
const SETTINGS_KEY = 'settings';
const PLANTS_KEY = 'plants';
const TOKEN_SECRET = 'rememberToken';
const DEFAULT_TREE_TYPE_GID = 114; // Wishing Flower, as in forest-app_api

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
      1,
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

const getToken = () =>
  typeof PluginAPI.getSecret === 'function'
    ? PluginAPI.getSecret(TOKEN_SECRET)
    : Promise.resolve(null);

// Node's HTTP client is used on desktop: the host deliberately strips Cookie
// headers from renderer requests, while the Forest API authenticates with a
// remember_token cookie. `require('https')` also makes the host run this in a
// spawned Node process, where fetch/https are available.
const NODE_REQUEST = `
  const [url, method, token, body] = args;
  const https = require('https');
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Cookie: 'remember_token=' + token,
      Origin: '${EXTENSION_ORIGIN}'
    };
    if (payload !== null) headers['Content-Length'] = Buffer.byteLength(payload);
    const req = https.request(url, { method: method, headers: headers }, (res) => {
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
  if (typeof data === 'string') return data.slice(0, 180);
  if (data && typeof data === 'object') {
    const value = data.error ?? data.message ?? data.errors ?? JSON.stringify(data);
    return String(typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 180);
  }
  return 'request failed';
}

async function forestRequest(method, path, body, token) {
  const url = FOREST_API + path;

  // Desktop: renderer requests cannot carry the auth cookie, so use Node.
  if (PluginAPI.cfg?.platform === 'desktop' && typeof PluginAPI.executeNodeScript === 'function') {
    const result = await PluginAPI.executeNodeScript({
      script: NODE_REQUEST,
      args: [url, method, token, body ?? null],
      timeout: 20000,
    });
    if (!result.success) {
      throw new Error(shortError(result.error || 'Node execution failed'));
    }
    const response = result.result || {};
    if (!response.ok) {
      throw new Error(`Forest API ${response.status}: ${apiError(response.data)}`);
    }
    return response.data;
  }

  // Mobile/native can send headers through the host HTTP bridge; browsers
  // generally refuse to set Cookie themselves and should use the desktop app.
  if (typeof PluginAPI.request !== 'function') {
    throw new Error('This Super Productivity version cannot make plugin HTTP requests');
  }
  return PluginAPI.request(url, {
    method,
    body: body ?? undefined,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Cookie: `remember_token=${token}`,
      Origin: EXTENSION_ORIGIN,
    },
    timeout: 20000,
  });
}

async function testConnection(token) {
  const plants = await forestRequest('GET', '/plants', null, token);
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

  const token = await getToken();
  if (!token) {
    snack('Open Forest settings and enter your remember token first.', 'WARNING');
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

    await forestRequest('POST', '/plants', buildPlant(minutes, endTime, task), token);

    plants[task.id] = task.timeSpent;
    await writePlants(plants);
    snack(`Planted a ${minutes}-minute Forest tree.`, 'SUCCESS');
  } catch (error) {
    logError('Planting failed:', error);
    snack(`Forest sync failed: ${shortError(error)}`, 'ERROR');
  } finally {
    inFlight.delete(lock);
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
  return {
    token: value('forest-token'),
    autoPlantOnComplete: checked('forest-auto'),
    minMinutes: clampInt(value('forest-min'), 1, 600, 1),
    tagId: clampInt(value('forest-tag'), 0, 100000, 0),
    treeTypeGid: clampInt(value('forest-tree'), 1, 100000, DEFAULT_TREE_TYPE_GID),
    includeTaskTitle: checked('forest-title'),
  };
}

async function saveForm() {
  const values = formValues();
  await settingsReady;

  if (values.token) {
    if (typeof PluginAPI.setSecret !== 'function') {
      throw new Error('This Super Productivity version cannot store secrets');
    }
    await PluginAPI.setSecret(TOKEN_SECRET, values.token);
  } else if (typeof PluginAPI.deleteSecret === 'function') {
    await PluginAPI.deleteSecret(TOKEN_SECRET);
  }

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
  await settingsReady;
  const token = (await getToken()) || '';

  await PluginAPI.openDialog({
    title: 'Forest integration',
    htmlContent: `
      <p>When a task is completed, plant a Forest tree for the time tracked on it.</p>
      <div class="field">
        <label for="forest-token">Remember token</label>
        <input id="forest-token" type="password" autocomplete="off" value="${escapeHtml(token)}" style="width: 100%" />
        <p>Find <code>remember_token</code> in the cookies of a <code>/api/v1/plants</code> request from the Forest browser extension. It is stored on this device only. Leave blank to remove it.</p>
      </div>
      <div class="field">
        <label for="forest-min">Minimum new tracked time (minutes)</label>
        <input id="forest-min" type="number" min="1" max="600" value="${settings.minMinutes}" />
      </div>
      <div class="field">
        <label for="forest-tag">Forest tag ID (0 = none)</label>
        <input id="forest-tag" type="number" min="0" max="100000" value="${settings.tagId}" />
      </div>
      <div class="field">
        <label for="forest-tree">Tree type GID</label>
        <input id="forest-tree" type="number" min="1" max="100000" value="${settings.treeTypeGid}" />
        <p>Default ${DEFAULT_TREE_TYPE_GID} is Wishing Flower. Use an unlocked tree's GID from the Forest API.</p>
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
          const entered = formValues().token;
          try {
            await testConnection(entered || (await getToken()) || '');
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
    showFor: ['TASK', 'SUBTASK'],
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
