# magpie-flatten

A general magpie plugin: a rule-driven local proxy that removes provider-side
"N model turns" walls. For each provider/model you enable, it folds prior
**assistant** turns in the request history into **user** turns (keeping meaning
with an `assistant: ` text prefix), and optionally fixes `store`, model prefix,
and extra headers. Works for both the **Responses** API (`input[]`) and the
**Chat Completions** API (`messages[]`).

You choose which providers/models it covers — one rule each. Nothing is
hard-coded to a vendor; unconfigured providers are never touched.

Repo: <https://github.com/zds-yrt/magpie-flatten>

## Install as a magpie plugin (from this repo)

Add this to `%USERPROFILE%\.config\magpie\plugins.json` (back it up first), then
restart magpie — it pulls this repository and installs the plugin:

```json
{ "spec": "github:zds-yrt/magpie-flatten" }
```

magpie fetches the repo, loads `package.json` (`"main": "./index.mjs"`,
default export `{ id, server }`) and, with a config present, starts the proxy on
`127.0.0.1:3457`. Verify it's up: `curl http://127.0.0.1:3457/` →
`{"ok":true,"rules":["<your rules>"]}`.

Then put a config at `%USERPROFILE%\.config\magpie-flatten\config.json`
(copy `config.example.json`), and point the providers you want covered at the
proxy (next section). Restart magpie again after editing providers.

## How it works

```
PI-Desktop / Codex / any client
        │  (magpie forwards the native /v1/responses request)
        ▼
magpie ──► provider base URL = http://127.0.0.1:3457/<ruleId>/v1
        ▼
magpie-flatten  (this plugin) — rewrites the body, then forwards to the real upstream
        ▼
provider upstream (/v1/responses or /v1/chat/completions)
```

Route by URL: `/<ruleId>/v1/responses` → `rule.upstream + /v1/responses`.
Only providers whose base URL you point here are affected.

## Choose which providers/models it covers

For each provider you want to cover, set its base URL in
`%USERPROFILE%\.config\magpie\providers.json` to the rule path, e.g. the `yc`
provider:

```json
"responses": "http://127.0.0.1:3457/yc/v1",
"chat":      "http://127.0.0.1:3457/yc/v1"
```

…and define a matching `yc` rule in `config.json`. Other providers stay on their
own URLs and are untouched.

## Config (per rule)

```json
{
  "defaultRule": "yc",
  "rules": {
    "yc": {
      "enabled": true,
      "upstream": "https://api.xingchiapi.com",
      "apiKeyEnv": "YC_API_KEY",
      "ua": "codex_cli_rs/0.51.0 (Windows 11) terminal",
      "originator": "codex_cli_rs",
      "flattenAssistant": true,
      "stripStore": true,
      "stripProviderPrefix": true,
      "onlyModels": ["gpt-6.1-sol"]
    }
  }
}
```

| field | meaning |
|---|---|
| `id` | rule id, also the URL segment (`/<id>/v1/...`) |
| `enabled` | `false` to disable without deleting |
| `upstream` | **origin only**, e.g. `https://api.xingchiapi.com` (path comes from the request) |
| `apiKey` / `apiKeyEnv` | bearer key, or the env var to read it from |
| `ua` | User-Agent to send (many vendors whitelist by UA: codex / pi / …) |
| `originator`, `headers` | optional extra headers |
| `flattenAssistant` | default `true` — assistant → user |
| `assistantRole`, `assistantPrefix` | demote target role / text prefix |
| `stripStore` | default `true` — force `store:false` |
| `stripProviderPrefix` | default `true` — `yc/gpt-6.1-sol` → `gpt-6.1-sol` |
| `modelMap` | explicit `{ "alias": "real-id" }` renames |
| `onlyModels` | guard: reject models not listed |

## Standalone (no magpie plugin loader)

```bash
set YCFLAT_CONFIG=%USERPROFILE%\.config\magpie-flatten\config.json
node proxy.mjs            # listens on :3457 (or PORT=…)
```

Then point the chosen provider base URLs at `http://127.0.0.1:3457/<ruleId>/v1`
the same way.

## Test

```bash
node selftest.mjs         # 17 checks, uses a local fake upstream
```

## Revert

- Set the provider base URLs in `providers.json` back to the real upstream.
- Or disable the rule (`"enabled": false`) / remove the plugin entry.

## License

MIT
