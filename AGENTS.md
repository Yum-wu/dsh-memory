# dsh-memory

> DSH 跨会话记忆宿主插件；记忆库在 `~/.dsh/memory`（独立 git 仓，禁入任何项目仓）。详细设计依据与红队威胁模型见 `ARCHITECTURE.md`。

## 硬规则
1. **禁 import 任何 `@deepseek-ai/*` 包**：本地插件在 profile 外解析不到；消息/段对象按官方结构手写。
2. **纯函数与插件分离**：解析/分词/检索/预算逻辑全部留在 `lib/memory-store.mjs`，`lib/index.js` 只做 Cordis 接线。
3. **路径安全边界**：`resolveWithinRoot` 必须保留全部四道拦截（禁绝对路径、禁 `:` ADS 数据流、`realpath` 复核、`nlink > 1` 防硬链接）。
4. **大小写不敏感跳过目录**：`collectDocuments` 与 `resolveWithinRoot` 均须用 `isSkippedDir()` 逐段拦截 `.git`/`node_modules`。
5. **系统段必设 `interpolate: false` + nonce 围栏**：防止字面 `{{...}}` 崩溃与数据越界冒充指令。
6. **`MEMORY.md` 仅放人工确认条目**：自动抽取高风险/指令性条目一律落 `pending/`；`MemoryError` 须保留 `[CODE]` 前缀。

## 验证命令
```powershell
node --test test/*.test.js
node tools/benchmark.mjs
```
