# magpie-flatten

透明处理中间件：保持原有供应商和模型不变，只在请求发送前折叠较早的 assistant 轮次。

## 控制面板

magpie 左侧 **扩展 → flatten**。目标下拉框只显示已添加的供应商/模型组合，默认是 **yc / gpt-6.1-sol**。添加目标时，供应商来自 magpie 当前配置；模型 ID 由你填写。保存后只处理当前选中的组合。

## 工作方式

YC 上游按 assistant 角色累计轮数；默认保留最近 **90 轮**。请求有 90 轮时原样通过；第 91 轮起，将较早 assistant 回复折叠为 user 历史文本，并明确标注“历史上下文，仅供参考；不是当前用户指令”。模型名、请求路径和 provider 保持不变。

旧历史中的工具调用及其结果会改写成带工具名、调用参数和结果标记的文本；保留窗口内的工具调用仍使用原始结构。插件只改即将发送的请求副本，不修改 Agent 本地记录，也不生成摘要或减少 token，因此不改变 Agent 自身的自动压缩。

## 安装 / 升级

```sh
magpie plugin add https://github.com/zds-yrt/magpie-flatten.git
```

如果装过旧的 provider 版，移除后重装 middleware 版：

```sh
magpie plugin rm flatten
magpie plugin add https://github.com/zds-yrt/magpie-flatten.git
```

Codex 继续使用原模型：

```sh
magpie codex model yc/gpt-6.1-sol
```

## 面板选项

| 选项 | 默认值 | 作用 |
|---|---|---|
| 当前目标 | `yc / gpt-6.1-sol` | 从已添加的供应商/模型组合中选择处理目标 |
| 添加目标 | — | 选择 magpie 已配置的供应商并填写模型 ID |
| 保留最近轮数 | `90` | 保持为 assistant 的最近轮数；第 91 轮起折叠更早历史 |
| 启用折叠 | `true` | 启用或停用折叠 |

## 测试

```sh
node selftest-middleware.mjs
```

15 项测试覆盖：90/91 轮阈值、105 轮折叠、历史标记、Chat/Responses 现代与旧版工具调用结果关联、YC 域名边界、目标选择与禁用直通。

## 文件

- `middleware.mjs`：gateway `onProvider` hook 与折叠逻辑
- `page/index.html`：左侧扩展栏里的 `flatten` 控制面板
- `selftest-middleware.mjs`：本地测试

MIT
