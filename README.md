# 角色卡工坊 Canary 0.1.5.0

零依赖、单文件离线 HTML 角色卡创作工坊源码与外部插件仓库。

## 目录结构

- `src/`：工坊核心源码（OS 内核、存储 HAL、Signal 运行时、RP-Hub 兼容与领域校验引擎、UI）
- `scripts/`：单文件构建与静态护栏脚本（`npm run build`）
- `test/`：自动化回归与护栏测试套件（`npm test`）
- `dist/`：构建产物单文件离线 HTML（`角色卡工坊 Canary 0.1.5.0.html`）
- `CW-plugin/`：官方外部插件目录、插件网络清单 `registry.json` 与 `插件开发手册.txt`

## 网络导入插件

在工坊内打开「设置 -> 插件」，点击「拉取清单」即可从本仓库默认源一键安装或更新 `CW-plugin/` 下的外部插件（内置 `raw.githubusercontent.com` 与 `cdn.jsdelivr.net` 自动镜像回退，也支持替换为任意自定义仓库源）。

默认清单地址：
`https://raw.githubusercontent.com/qiyuan2403/CW-plugin/main/CW-plugin/registry.json`

## 本地开发与测试

```bash
npm run build
npm test
```
