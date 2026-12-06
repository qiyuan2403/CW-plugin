# 角色卡工坊 Canary 0.1.5.1

零依赖角色卡创作与精修工坊（支持在线同源工作台与单文件离线 HTML 双形态）。

## 目录结构

- `src/`：工坊核心源码（内核、本地存储、响应式界面、RP-Hub 兼容与角色卡校验）
- `CW-plugin/`：扩展模块源码与构建产物（`pi-harness` 领域 Agent 与 RP-Hub 试聊联调台、本地向量库、移动端日志面板）
- `scripts/`：单文件构建、插件打包与 Cloudflare Pages 静态站构建脚本
- `test/`：自动化回归与静态护栏测试套件（`npm test`）
- `dist/`：单文件离线 HTML 产物（`角色卡工坊 Canary 0.1.5.1.html`）

## 构建与测试

```bash
# 构建单文件离线 HTML 与外部扩展模块
npm run build

# 构建 Cloudflare Pages 在线同源发布目录 (.pages-dist/)
npm run build:pages

# 一键构建并发布至 Cloudflare Pages 正式环境
npm run deploy:pages

# 运行全量测试
npm test
```

## Cloudflare Pages 部署参数

- 构建命令：`npm run build:pages`
- 构建输出目录：`.pages-dist`
- 在线版首次打开会自动同源挂载 `Pi 工作台`（含对话制卡与 RP-Hub 试聊联调台），扩展清单默认读取同源 `./CW-plugin/registry.json`；单文件离线版仍保持纯内核零插件内嵌。
