# Forest Integration for Super Productivity

Plants a tree in [Forest](https://www.forestapp.cc/) for the time you tracked on
a task in Super Productivity. The request format follows the unofficial
[`forest-app_api`](forest-app_api) client in this repository.

## What it does

- When a task is **completed**, the plugin plants a successful Forest tree whose
  duration matches the task's tracked time (`task.timeSpent`, rounded to the
  nearest minute).
- If you complete the same task again after tracking more time, only the **newly
  tracked** time is planted, so repeated completions do not create duplicate
  trees. The last synced amount is kept in Super Productivity's synced plugin
  data.
- Only **parent tasks** are synced. Super Productivity already includes subtask
  time in the parent task's total, so planting trees for tasks inside a parent
  would double-count that time in Forest. Neither auto-plant nor the manual
  menu entry plants trees for subtasks.
- A parent task's context menu also has **Plant tree in Forest** for manual
  syncing.
- Task titles can be sent as the tree note; this can be turned off in settings.

## Setup

1. Pack the plugin: `node scripts/pack.mjs` (Node 20.15+). This writes
   `plugin.zip`.
2. In Super Productivity: **Settings → Plugins → Choose Plugin File**, then
   select `plugin.zip`.
3. Click the **park** button in the app header and enter your Forest
   `remember_token`:
   - Install the [Forest browser extension](https://chromewebstore.google.com/detail/forest-stay-focused-be-pre/kjacjjdnoddnpbbcjilcajfhhbdhkpgk)
     and log in.
   - Open DevTools → Network, plant a tree in the extension, and inspect a
     request to `https://c88fef96.forestapp.cc/api/v1/plants`.
   - Copy the `remember_token` cookie value into the plugin settings.
   - Use **Test connection** to check it.
4. On the **desktop app**, allow the Node execution permission when prompted.
   The Forest API authenticates with a cookie, and Super Productivity strips
   cookies from normal renderer requests; Node performs those requests instead.
   Without this permission the plugin loads but cannot reach Forest.
5. Optional settings: minimum tracked minutes before a tree is planted (default
   1), Forest tag ID (default `0`, no tag), the tree type picked from your
   unlocked trees (default `114`, Wishing Flower), auto-plant on completion,
   and including the task title in the tree note.

The token is stored with `PluginAPI.setSecret`, so it stays on that device and
is not synced, exported or backed up. Enter it again on each device. The other
settings and the last-synced amounts are synced with your Super Productivity
data. Requests send the token as a `remember_token` cookie, matching the Python
client.

The **Unlocked tree** dropdown is filled from
`GET /api/v1/tree_types/unlocked` using the token in the settings dialog;
changing the token refreshes the list. A **Custom tree GID** field is available
as an override.

## Platform notes

- **Desktop** is the recommended platform (Node handles the auth cookie).
- **Mobile/native** uses the plugin HTTP bridge, which can send headers
  natively; this depends on the platform's HTTP implementation.
- The **web app** cannot reliably set a `Cookie` header from JavaScript, so
  Forest API calls are likely to fail there. Use the desktop app instead.

Forest's API is unofficial and may change. This plugin is not affiliated with
or endorsed by Seekrtech.

## Development

- `manifest.json` declares the API host, data sharing, and required permissions.
- `plugin.js` is plain JavaScript; no build step or dependencies are needed.
- `types.ts` is the Super Productivity plugin API reference used while writing
  this plugin. `forest-app_api/` is the Python client whose endpoints and
  payloads were mirrored; neither file is included in `plugin.zip`.
- Add `// @ts-check` to `plugin.js` after installing
  `@super-productivity/plugin-api` if you want editor type checking.
- Test on a separate Super Productivity instance, e.g.
  <https://test-app.super-productivity.com>, not on real task data. Open the
  browser console (F12) to inspect errors.

## Files

| File                            | Purpose                                     |
| ------------------------------- | ------------------------------------------- |
| `manifest.json`                 | Plugin id, permissions, API host             |
| `plugin.js`                     | All plugin logic                            |
| `icon.svg`                      | Plugin icon                                 |
| `scripts/pack.mjs`              | Builds `plugin.zip` and prints its SHA-256  |
| `.github/workflows/release.yml` | Attaches `plugin.zip` to a version tag      |
