# magpie-flatten

让 **yc（api.xingchiapi.com）的 GPT 模型**不再在「模型已回复 105 轮」时中断。

## 问题（实测，不是推测）

上游对单次请求里的 assistant 轮数有硬上限。历史一旦超过，请求直接 400：

```json
{"error":{
  "code":"session_turn_limit_exceeded",
  "message":"当前会话模型已回复 105 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续，或输入 /new 新开会话；其他客户端请新建对话。This conversation has reached 105 model turns. …",
  "type":"invalid_request_error"
}}
```

实测边界（`node selftest` 之外的直接压测）：

| 请求里的 assistant 轮 | 上游结果 |
|---|---|
| 105 | 400 `session_turn_limit_exceeded` |
| 106 | 400 同上 |
| 200（全部折叠成 user） | **200 OK** |

所以墙不是上下文长度，而是**轮数计数**；而它数的是 assistant 角色，不是内容。

## 它做什么

在 `auth.loader().fetch` 里，每次请求：

1. **折叠**：最近 `keepTurns`（默认 20）轮保持 assistant 身份，更早的 assistant 轮改成 user 轮，文字前加 `assistant: `。内容一字不丢，只改角色 → 上游永远数不到上限，模型照样看得到完整历史。
2. **协议**：yc 只接受 `/v1/responses`（`/v1/chat/completions` 已被上游停用），且只接受流式。插件把 magpie 的 Chat Completions 翻成 Responses 发出去，再把 Responses SSE 翻回 Chat SSE。
3. **兜底**：万一上游仍然回 `session_turn_limit_exceeded`，插件会把**全部** assistant 轮折叠后重试一次。
4. **不用登录**：密钥、地址、模型列表直接读 magpie 自己的 `providers.json`（默认 `yc` 这一条），不复制、不落盘、不需要输入。

## 装上之后怎么用

```sh
magpie plugin add https://github.com/zds-yrt/magpie-flatten.git   # 或本地路径
```

然后在 agent 里选模型时，用 **`flatten/`** 前缀的那个（例如 `flatten/gpt-6.1-sol`），而不是 `yc/gpt-6.1-sol`。

Codex 里就是：

```sh
magpie codex model flatten/gpt-6.1-sol
```

`flatten` 的模型列表 = magpie 里 yc 的模型列表（`models` + `pickedFrom`，去掉 `delisted`）。

### 关于那个「登录」按钮

magpie 会给**每个**插件提供的 provider 画一个登录入口，这不是本插件要来的。本插件声明的是**免密钥方式**（`keyless: true`）：点一下不需要填任何东西，它只是去 `providers.json` 确认 yc 的密钥在，然后就变成「已登录」。真正的密钥始终只在 magpie 里。

### 控制面板

装好后：**Settings → Plugins → flatten**（宽窗口下也在左侧栏里多一项）。可以改：

| 选项 | 默认 | 含义 |
|---|---|---|
| 保留最近轮数 `keepTurns` | `20` | 这几轮仍以 assistant 发出；更早的折叠 |
| 启用折叠 `foldEnabled` | `true` | 关掉 = 原始行为（会撞墙），用于排查 |
| 借用供应商 `provider` | `yc` | 从 magpie 的哪条 provider 借 key/base/模型 |
| provider id `providerId` | `flatten` | 选模型时看到的前缀 |

保存走 magpie 的插件 options，下一次请求生效。也可以在 **Plugins 页 → Options** 里直接改 JSON。

## 它不做什么

- 不压缩、不改写你的会话内容（只改请求里 assistant 的角色）。
- 不解决上下文窗口本身（那是 Codex 的 `auto_compact_token_limit`）。
- 不碰 magpie 的 `providers.json`，不代理其它供应商，不开端口。

## 测试

```sh
node selftest-provider.mjs   # 17 项，无网络：折叠、协议翻译、SSE、限流重试、缺配置报错
```

## 目录

```
index.mjs              导出 FlattenProviderPlugin
provider.mjs           折叠 + Chat<->Responses 翻译 + fetch 改写
ui/settings.html       Settings 里的控制面板
selftest-provider.mjs  自测
```

## 许可

MIT
