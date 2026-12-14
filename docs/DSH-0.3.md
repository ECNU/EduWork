# DSH 0.3 插件联调

公版正在单独验证 [DSH 0.3.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1)。本轮适配从 `integration/dsh-0.3` 创建主题分支，PR 也请选择该分支作为目标。日常修复按[贡献指南](../CONTRIBUTING.md)走 main。请在[专题任务](https://github.com/ECNU/EduWork/issues?q=is%3Aissue+label%3A%22DSH+0.3.0+%E9%80%82%E9%85%8D%22)中留言认领。

这里运行独立的官方 Web 与本地插件。EduWork 默认桌面、普通插件 CI 与发行装配仍用原内核，现有检查通过不能代替 0.3 验证。Electron、机构登录、远控及真实升级需另做验收。

## 准备一次开发环境

使用 Node.js 24.22.3 和随附的 npm，先在仓库根目录核对 `node -v`。从[独立版本锁](../third_party/dsh/candidate-v0.3.0-rc.1/LOCK.json)安装，不需要克隆上游或提供账号。安装阶段需要访问 npm。

```sh
node dsh-desktop/scripts/prepare-dsh-runtime.mjs --source npm --lock third_party/dsh/candidate-v0.3.0-rc.1/LOCK.json --output dist/dsh030
node scripts/dsh030/check.mjs --runtime dist/dsh030
node scripts/dsh030/web-smoke.mjs --runtime dist/dsh030
```

第一条命令要求输出目录不存在。已经准备好的环境可以直接从第二条开始复用。锁变化后请用新的输出目录并相应调整后续命令。

成功时可看到 `dshVersion`、源码提交和依赖锁摘要。最后一步用独立临时配置启动官方 Web，检查回环 HTTP 响应与合成插件的实际加载来源和状态，完成后退出。它不需要浏览器、模型密钥、桌面安装或 npm 发布权限。

## 检查自己的插件

先在[包维护指南](PACKAGES.md)中查找插件的开发目录和检查命令。以下以消息编辑为例，未适配的旧版本会报告不符合目标版本的依赖项。

```sh
node scripts/dsh030/check.mjs --runtime dist/dsh030 --plugin packages/dsh-message-edit
```

只读取目标插件的清单，调用固定 Runtime 的 `evaluatePluginCompatibility`，不加载目标插件代码、不使用兼容豁免。`satisfied` 表示声明满足要求，`undeclared` 表示包未声明 DSH 要求，两者都需要继续验证。请核对真实 API、必需依赖和旧版兼容性，避免用宽泛的版本范围掩盖问题。

要验证已构建的 Web 插件，请将下方路径换成你自己的可信插件目录。先完成该包自己的依赖安装和构建。

```sh
node scripts/dsh030/web-smoke.mjs --runtime dist/dsh030 --plugin packages/dsh-message-edit
```

此步骤会执行本地插件代码。临时 profile 通过目录链接挂载本地包，Windows 需要能创建目录联接。只适用于具备 `dsh.bundle`、在官方 Web 下有启用入口且依赖齐备的包。自带桌面服务、依赖其他 EduWork 插件或默认关闭的能力需要专门测试环境。不要修改产品默认开关来通过此检查。请勿上传真实用户数据、凭据或本机配置。

## Windows 桌面联调

先按上文准备 npm Runtime。另备一份 [锁定提交的官方源码](https://github.com/deepseek-ai/deepseek-harness/tree/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87)，保留原始换行符。以下 PowerShell 示例从仓库根目录运行，`$Upstream` 指向包含 `apps` 与 `packages` 的源码目录。工具与 Electron 仅需准备一次。

```powershell
$Upstream = (Resolve-Path ../deepseek-harness-0.3.0-rc.1).Path
$Tools = 'dist/dsh030-tools/apps/desktop'
New-Item -ItemType Directory -Path $Tools
Copy-Item third_party/dsh/candidate-v0.3.0-rc.1/desktop-probe/package*.json $Tools
npm ci --prefix $Tools --ignore-scripts --no-audit --no-fund
node dsh-electron/scripts/prepare-electron.mjs --upstream dist/dsh030-tools --output dist/dsh030-electron
```

使用原始 Electron 可执行文件和新的输出目录。需要能创建目录联接。以下命令会校验 Host 和 Electron 源码、编译桌面壳，用独立的测试入口启动两次真实 Electron，复用同一份合成配置。它使用官方工作台、EduWork 窗口与预加载桥接、独立 Node Host，输入草稿后退出，再次启动时检查草稿是否恢复。无需模型密钥。

```powershell
$env:EDUWORK_TEST_DSH030_UPSTREAM = $Upstream
node --test dsh-host/test/native-030.test.mjs
node scripts/dsh030/desktop-smoke.mjs --upstream $Upstream --runtime dist/dsh030 --desktop-tools $Tools --electron dist/dsh030-electron/runtime/electron.exe --output dist/dsh030-smoke-01
```

查看输出目录的 `report.json`、`cold.png` 和 `restart.png`。`*-inventory.json` 来自官方插件清单接口，记录启用与运行状态。`*-sources.json` 来自合成插件，记录 Host 实际解析的入口、包版本与路径。必需项漏载、来源错误、匿名请求获准或退出未确认都会使检查失败。输出包含本机路径和临时配置，仅在本地查看。

这条路径只供联调。产品启动与升级流程、完整 EduWork 插件组合、旧数据迁移、模型调用及机构登录需单独验证。默认桌面锁和发行入口保持原样。

## 提交前

- 写明实际运行的版本、插件路径和验证结果，区分清单通过、实际加载和用户操作验证。界面变化附前后对比。
- 如果上游已有相近能力，比较相同输入下的行为、权限及数据保留情况。可以先提对照结果，再讨论是否移除旧实现。
- 主题 PR 保持单一目的。产品装配锁、npm 发布和正式升级验收由维护者协调。
