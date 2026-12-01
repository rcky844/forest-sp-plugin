# Forest Integration for Super Productivity

Plants a tree in [Forest](https://www.forestapp.cc/) for the time you tracked on
a task in Super Productivity. The request format follows the unofficial
[`forest-app_api`](https://github.com/firesmasher231/forest-app_api) client in this repository.

## What it does

- When a task is **completed**, the plugin plants one or more successful Forest
  trees for its tracked time (`task.timeSpent`, rounded to the nearest minute).
  Each tree is capped at 180 minutes (3 hours), matching Forest's current limit.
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
3. Click the **park** button in the app header. Enter a Forest `remember_token`
   if available; this is the preferred auth path. An OAuth refresh token can
   also be configured as a fallback. Select **Test connection** to check it.
   This plugin does not provide a Forest sign-in window or issue OAuth
   credentials, so use only a refresh token made available through a supported
   Forest sign-in/integration flow.
4. On the **desktop app**, allow the Node execution permission when prompted.
   Without this permission the plugin cannot make its HTTPS requests.
5. Optional settings: minimum tracked minutes before a tree is planted (default
   1), a Forest tag selected by name and ID (or `None`), the tree type picked
   from your unlocked trees (default `114`, Wishing Flower), auto-plant on
   completion, and including the task title in the tree note.

Both credentials are stored with `PluginAPI.setSecret`, so they stay on that
device and are not synced, exported or backed up. The plugin sends the
`remember_token` as a cookie when configured; if that request is rejected, it
can fall back to OAuth Bearer auth using `refresh_token`. Short-lived OAuth
access tokens are kept in memory and refreshed as needed. Other settings and
last-synced amounts are synced with your Super Productivity data.

The **Forest tag** dropdown is filled from `GET /api/v1/tags`. Entries show
`<name> (ID <tag_id>)`; deleted tags are marked `, deleted`. The selected
`tag_id` is sent when planting. The **Unlocked tree** dropdown is filled from
`GET /api/v1/tree_types/unlocked`; changing either credential refreshes both
lists. A **Custom tree GID** field is available as an override.

## Platform notes

- **Desktop** is the recommended platform (Node handles HTTPS requests).
- **Mobile/native** uses the plugin HTTP bridge; this depends on the platform's
  support for cookie and Authorization headers.
- The **web app** may block these cross-origin requests. Use the desktop app if
  the web app's HTTP bridge cannot reach Forest.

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
