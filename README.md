# magpie-flatten

A magpie **provider plugin** (no local service, no port, no `providers.json`
URL edits). For each provider/model you enable, it folds prior **assistant**
turns in the request history into **user** turns (keeping meaning with an
`assistant: ` text prefix) inside `auth.loader().fetch`, then forwards upstream.
This defeats provider-side "N model turns" walls.

It works for both the **Responses** API (`input[]`) and the **Chat Completions**
API (`messages[]`), and translates between them when the SDK hands us Chat while
the upstream only speaks Responses (e.g. yc). Only providers/models you list are
affected; nothing else is touched.

Repo: <https://github.com/zds-yrt/magpie-flatten>

## Install in magpie (from this repo)

Add to `%USERPROFILE%\.config\magpie\plugins.json` (back it up first), then
restart magpie:

```json
{ "spec": "github:zds-yrt/magpie-flatten" }
```

magpie loads `index.mjs` → `FlattenProviderPlugin`, which exposes a provider
(named by `providerId`, default `flatten`). Pick that provider and its models in
magpie; requests to those models run through the flattener. No port is opened.

## Configure (per provider/model)

Copy `config.example.json` to `%USERPROFILE%\.config\magpie-flatten\config.json`
(or point the plugin option `config` / env `YCFLAT_CONFIG` at it):

```json
{
  "providerId": "flatten",
  "defaultRule": "yc",
  "rules": {
    "yc": {
      "enabled": true,
      "upstream": "https://api.xingchiapi.com",
      "apiKeyEnv": "YC_API_KEY",
      "ua": "codex_cli_rs/0.51.0 (Windows 11) terminal",
      "originator": "codex_cli_rs",
      "models": ["gpt-6.1-sol"],
      "protocol": "responses",
      "flattenAssistant": true,
      "stripStore": true,
      "stripProviderPrefix": true
    }
  }
}
```

| field | meaning |
|---|---|
| `providerId` | the magpie provider this plugin exposes (default `flatten`) |
| `upstream` | **origin only**, e.g. `https://api.xingchiapi.com` |
| `apiKey` / `apiKeyEnv` | bearer key, or env var to read it from |
| `ua` | User-Agent to send (many vendors whitelist by UA: codex / pi / …) |
| `originator`, `headers` | optional extra headers |
| `models` | model ids this rule serves (they become the provider's models) |
| `protocol` | `responses` \| `chat` \| `auto` — what the upstream speaks |
| `flattenAssistant` | default `true` — assistant → user |
| `assistantRole`, `assistantPrefix` | demote target role / text prefix |
| `stripStore` | default `true` — force `store:false` |
| `stripProviderPrefix` | default `true` — `yc/gpt-6.1-sol` → `gpt-6.1-sol` |
| `modelMap` | explicit `{ "alias": "real-id" }` renames |
| `onlyModels` | guard: reject models not listed |

### protocol notes

- Magpie drives plugin providers through `@ai-sdk/openai-compatible`, which
  emits **Chat Completions**. If the upstream only serves **Responses**, set
  `"protocol": "responses"` and the plugin translates Chat↔Responses (JSON and
  SSE) around the fold.
- If the upstream speaks Chat Completions, leave `"auto"` (or `"chat"`) — the
  plugin just folds `messages` and forwards to `/v1/chat/completions`.
- Per-model `api.url`/`api.npm` are also declared, so each model in the exposed
  provider points at its own rule's upstream.

## Test

```bash
node selftest-provider.mjs   # 19 checks, local fake upstream, both protocols + SSE
```

## Legacy

`proxy.mjs` / `selftest.mjs` are the previous **service edition** (localhost
port + `providers.json` base-URL redirect). They are kept for reference only and
are not wired into `index.mjs`.

## Revert

Remove the `github:zds-yrt/magpie-flatten` entry from `plugins.json`, or set a
rule's `"enabled": false`.

## License

MIT