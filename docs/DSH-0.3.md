# DSH 0.3 插件联调

公版桌面构建锁定 [DSH 0.3.0-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.5)。后续适配和日常修复均按[贡献指南](../CONTRIBUTING.md)从 `main` 创建主题分支，PR 目标选择 `main`。请在[专题任务](https://github.com/ECNU/EduWork/issues?q=is%3Aissue+label%3A%22DSH+0.3.0+%E9%80%82%E9%85%8D%22)中留言认领。

这里运行独立的官方 Web 与本地插件。[插件检查及发包前检查](PACKAGES.md)按各包声明的开发依赖或 Runtime 执行，部分包保留旧版兼容测试。公版桌面使用上面的官方 npm 锁、正式 npm 插件、独立的客户端编译器和桌面扩展依赖。机构登录、远控及真实升级需另做验收。

验证当前桌面时，按 [CI 装配流程](../.github/workflows/validate-pinned-dsh-source.yml)运行两项检查。不要把旧测试的 Runtime 路径统一改指向新版，部分用例依赖旧版的设置接口、鉴权方式或版本号。

- [设置检查](../scripts/probe-pinned-dsh-settings.mjs)验证并发限制、排队与取消、账号状态变化时的技能可用性。
- [整包装配检查](../scripts/probe-pinned-dsh-source-product.mjs)用随包的 OIDC 插件和 Pi 适配器计算图片大小限制，并在 Host 重启后验证历史会话的附件下载、媒体分段读取与越界拒绝。检查使用合成数据，不调用外部模型。

常规装配先执行 `scripts/dsh030/prepare-desktop-runtime.mjs`，再按 [CI 中的装配步骤](../.github/workflows/validate-pinned-dsh-source.yml) 编译客户端和 Host、核对插件输入、准备产品身份。Windows、macOS 和 Linux 分别在复制前后核对插件文件。设置导航图标由官方插槽提供。桌面保留消息正文交互和自动审批图标适配，Studio 使用 webpack 打包，按锁保留解析视频项目配置所需的 TypeScript。以下独立开发包继续禁用更新，不能直接转换为发行包。

rc.5 中 PowerShell 和 Bash 工具都允许调用方在执行时省略 `description`。模型参数声明仍要求提供说明，显式传入空白说明仍会被拒绝。两种工具在超时转入后台后，终端卡片会标明任务仍在运行。

## 准备一次开发环境

使用 Node.js 24.22.3 和随附的 npm，先在仓库根目录核对 `node -v`。从[独立版本锁](../third_party/dsh/candidate-v0.3.0-rc.5/LOCK.json)安装，不需要克隆上游或提供账号。安装阶段需要访问 npm。已准备过 rc.1、rc.2、rc.3 或 rc.4 的开发者请使用新的输出目录，按下方命令重新准备 Runtime 和桌面工具。联调锁还单独包含 Memory 所需的官方 `@deepseek-ai/dsh-storage-sqlite`。若提示 `Stale Runtime receipt`，请用新目录重建 Web 和桌面 Runtime。

```sh
node dsh-desktop/scripts/prepare-dsh-runtime.mjs --source npm --lock third_party/dsh/candidate-v0.3.0-rc.5/LOCK.json --output dist/dsh030-rc5
node scripts/dsh030/check.mjs --runtime dist/dsh030-rc5
node scripts/dsh030/web-smoke.mjs --runtime dist/dsh030-rc5
```

第一条命令要求输出目录不存在。已经准备好的环境可以直接从第二条开始复用。锁变化后请用新的输出目录并相应调整后续命令。

成功时可看到 `dshVersion`、源码提交和依赖锁摘要。最后一步用独立临时配置启动官方 Web，检查回环 HTTP 响应与合成插件的实际加载来源和状态，完成后退出。它不需要浏览器、模型密钥、桌面安装或 npm 发布权限。

## 检查自己的插件

先在[包维护指南](PACKAGES.md)中查找插件的开发目录和检查命令。以下以消息编辑为例，未适配的旧版本会报告不符合目标版本的依赖项。

```sh
node scripts/dsh030/check.mjs --runtime dist/dsh030-rc5 --plugin packages/dsh-message-edit
```

只读取目标插件的清单，调用固定 Runtime 的 `evaluatePluginCompatibility`，不加载目标插件代码、不使用兼容豁免。`satisfied` 表示声明满足要求，`undeclared` 表示包未声明 DSH 要求，两者都需要继续验证。请核对真实 API、必需依赖和旧版兼容性，避免用宽泛的版本范围掩盖问题。

要验证已构建的 Web 插件，请将下方路径换成你自己的可信插件目录。先完成该包自己的依赖安装和构建。

```sh
node scripts/dsh030/web-smoke.mjs --runtime dist/dsh030-rc5 --plugin packages/dsh-message-edit
```

此步骤会执行本地插件代码。临时 profile 通过目录链接挂载本地包，Windows 需要能创建目录联接。只适用于具备 `dsh.bundle`、在官方 Web 下有启用入口且依赖齐备的包。自带桌面服务、依赖其他 EduWork 插件或默认关闭的能力需要专门测试环境。不要修改产品默认开关来通过此检查。请勿上传真实用户数据、凭据或本机配置。

## Windows 桌面联调

桌面使用独立的 npm Runtime，保留 Web 原包用于对照。另备一份 [锁定提交的官方源码](https://github.com/deepseek-ai/deepseek-harness/tree/42235f1263a2e7bd2e07617d27f498dcbb77a261)，保留原始换行符。以下 PowerShell 示例从仓库根目录运行，`$Upstream` 指向包含 `apps` 与 `packages` 的源码目录。工具与 Electron 仅需准备一次。

```powershell
$Upstream = (Resolve-Path ../deepseek-harness-0.3.0-rc.5).Path
$DesktopRuntime = 'dist/dsh030-rc5-desktop'
node scripts/dsh030/prepare-desktop-runtime.mjs --output $DesktopRuntime
$Tools = 'dist/dsh030-rc5-tools/apps/desktop'
New-Item -ItemType Directory -Path $Tools
Copy-Item third_party/dsh/candidate-v0.3.0-rc.5/desktop-probe/package*.json $Tools
npm ci --prefix $Tools --ignore-scripts --no-audit --no-fund
node dsh-electron/scripts/prepare-electron.mjs --upstream dist/dsh030-rc5-tools --output dist/dsh030-rc5-electron
```

使用原始 Electron 可执行文件和新的输出目录，确保当前用户可以创建目录联接。以下命令会校验 Host 和 Electron 源码、编译桌面壳，用独立入口启动三次真实 Electron。每次均检查桌面认证、窗口桥接和退出状态。电脑操作服务应保持未激活。无需模型密钥。

首次启动使用 EduWork 配置生成流程预装两个合成插件，在官方工作台输入草稿后退出。重启前模拟停用其中一个插件、手装另一个插件的同名新版，并写入旧版 `agent-loop.agents` 字段。重启后检查草稿恢复、插件启停与来源，确认上游忽略旧字段且同一配置中的并行工具调用上限仍生效。第三次启动前只移除手装记录，保留目录联接。检查插件代码、清单和设置重读均切回内置版，之前停用的插件仍然停用。

```powershell
$env:EDUWORK_TEST_DSH030_UPSTREAM = $Upstream
$env:EDUWORK_DSH030_DESKTOP_RUNTIME = $DesktopRuntime
node --test dsh-host/test/native-030.test.mjs scripts/dsh030/desktop-bundles.test.mjs
node scripts/dsh030/desktop-smoke.mjs --upstream $Upstream --runtime $DesktopRuntime --desktop-tools $Tools --electron dist/dsh030-rc5-electron/runtime/electron.exe --output dist/dsh030-rc5-smoke-01
```

桌面检查还会用 Memory 的存储定义和独立 SQLite 文件保存一条合成会话设置。冷启动写入，重启后读回，Host 退出后再直接打开 SQLite 核对。报告中三次 `memoryPolicy` 应依次为 `written`、`restored` 和 `restored`，`sqliteReopened` 应为 `true`。这项检查只覆盖存储接入，记忆插件的完整加载和检索需要单独测试。

查看输出目录的 `report.json`、`cold.png`、`restart.png` 和 `orphan.png`。`*-inventory.json` 来自官方插件清单接口，记录启用与运行状态。`*-sources.json` 来自合成插件，记录 Host 实际解析的入口、包版本与路径。必需项漏载、来源错误、匿名请求获准或退出未确认都会使检查失败。输出包含本机路径和临时配置，仅在本地查看。

rc.5 原包可能执行手装新版的代码，同时读取内置旧版的挂载配置。桌面联调只调整产品列为可选的同名包。用户目录有直接安装记录和文件时，优先使用手装版。缺少安装记录时，启动和配置检查通过上游的插件解析机制从产品目录加载，不删除残留文件。平台、版本和配置检查仍由上游执行。报告里的 `probeVersion` 和 `patchVersion` 应一致，重启后还要确认设置重读使用新版入口。桌面准备命令会校验原文件与适配后的哈希并写入回执，输出目录必须是新路径。

桌面联调还沿用两项已核对的修正。会话持续写入时，搜索以活跃会话的内存内容为准，仍校验持久化会话的增删、头信息和非活跃会话的版本。在 Windows 清理备份硬链接时，如果客户端文件的内容和修改时间都没变，保留当前模块版本。内容变化或显式重建仍触发重载。已有桌面联调目录需要重新准备。独立 Web 保持官方原包。

“更多”菜单中的“创建你的插件”会先查询官方 Agent 预设列表。代码工作视图未开启、Creator 未启用或预设不可用时，入口会显示原因，保留原有草稿。可用时仍由上游创建草稿，不自动发送或启用预设。

以下回归从未修改的 npm Runtime 读取输入，仅在测试临时目录应用修正。请先按上文准备独立 Web Runtime，并确保临时目录支持硬链接。

```powershell
$env:EDUWORK_TEST_RUNTIME = (Resolve-Path 'dist/dsh030-rc5').Path
node --test scripts/test/session-search-runtime.test.mjs scripts/test/client-module-metadata-runtime.test.mjs scripts/test/entry-customization-runtime.test.mjs
```

这条路径只供联调。产品启动与升级流程、完整 EduWork 插件组合、旧数据迁移、模型调用及机构登录需单独验证。默认桌面锁和发行入口保持原样。

### Windows 安装版更新检查

沿用上文的 `$Upstream`、`$Tools` 和原始 Electron。给本机回环 HTTPS 服务准备一对临时测试证书和私钥（PEM 格式），用 `EDUWORK_TEST_TLS_CERT` 和 `EDUWORK_TEST_TLS_KEY` 指定文件路径。仅本次更新会话校验证书指纹，无需安装系统证书。每次使用新的输出目录。

```powershell
node scripts/dsh030/windows-updates.mjs --upstream $Upstream --desktop-tools $Tools --electron dist/dsh030-rc5-electron/runtime/electron.exe --output dist/dsh030-rc5-updates-01
```

检查使用锁定的上游协调器和真实 `electron-updater`。测试进程将 GitHub 请求定向到回环服务，同时验证旧静态源和分目录的双渠道静态源。`github`、`generic` 和 `named` 三组均应输出 `passed`，覆盖拒绝降级、关闭更新后重新打开服务、稳定与预览切换、差分不可用时回退整包、下载中断和摘要错误后重试。

双渠道场景使用两个独立进程和同一份隔离偏好。第一个模拟 0.4.16 客户端，从 `latest.yml` / `dev.yml` 取得 0.5.0 的信息，主动订阅预览后关闭软件更新。第二个模拟 0.5.0，恢复检查后按订阅读取新目录，验证更高正式版、下一轮预览、误投拦截及撤回。两次启动使用同一套锁定的 rc.4 协调器，未执行旧版安装器。

同一测试客户端在放量 10% 时应看不到新版，扩大到 50% 后应收到新版，本地 `.updaterId` 保持一致。版本查询、清单、跨来源重定向、安装器和差分文件请求均不得携带 `x-user-staging-id`、`x-client-*` 或 `x-dsh-*`。下载内容为合成字节，到达待安装状态即退出。完整安装、旧数据迁移和再次升级需用实际客户端验收。

## 提交前

- 写明实际运行的版本、插件路径和验证结果，区分清单通过、实际加载和用户操作验证。界面变化附前后对比。
- 如果上游已有相近能力，比较相同输入下的行为、权限及数据保留情况。可以先提对照结果，再讨论是否移除旧实现。
- 主题 PR 保持单一目的。产品装配锁、npm 发布和正式升级验收由维护者协调。

### Windows 独立开发包

维护者可用 `node --test scripts/dsh030/windows-assembly.test.mjs` 验证两套 Node.js 锁、桌面身份、更新限制和会话文件卡片依赖。默认桌面装配仍使用发行锁。

`dsh-electron/scripts/assemble-windows.mjs --dsh030` 只接受另行准备的 rc.5 开发产品和匹配的 Host、Electron 壳。为延续 rc.2 开发包的隔离数据目录，发行标识沿用 `eduwork-rc2-dev`。实际内核由 `dshVersion` 和 `dshCommit` 共同校验。沿用原有的 `--product`、`--shell-build`、`--electron-runtime`、`--version` 和 `--output` 参数。输出使用新的独立目录，末级目录名为 `electron-candidate`。开发包只支持 Windows 便携布局，禁用更新和历史数据迁移。rc.4 上游默认启用自动电脑操作，EduWork 联调配置通过上游配置项保留默认关闭的行为。此步骤不负责构建插件，也不更改已发布的 npm 包或版本锁。

Windows 便携开发包首次启动时会在后台并行预读随包模块的清单、脚本和翻译文件，每个文件只读首字节。预读最多同时打开 4 个文件，20 秒后停止安排新读取。完成后在隔离的浏览器数据目录中写入空标记，同一目录和版本重启时跳过。预读失败不阻止启动，插件的实际加载和校验仍由 Host 负责。

#### 从已发布的 npm 包或源码装配

以下入口专用于 Windows x64 隔离开发包。使用前文的 `$DesktopRuntime`、`$Upstream`、`$Tools`，以及官方 Node.js 24.22.3 Windows x64 解压目录内的 node.exe 和随附 npm。开发模式使用该 npm 自带的 pacote 按 [增量清单](../third_party/dsh/candidate-v0.3.0-rc.5/desktop-extras.json) 校验并提取浏览器、Playwright、外部智能体及 TypeScript 依赖，不改动原 Web 与桌面 Runtime。

先在仓库外新建 `$Build`，选择一种插件来源。两种方式都使用独立的 Windows 便携开发包，保留原有的更新和迁移限制。

- 验收已发布插件时，在下方 `prepare-plugins.mjs` 命令中加上 `--published`。它使用 [产品插件锁](../third_party/dsh/candidate-v0.3.0-rc.5/source-probe/) 和 19 份发布回执运行 `npm ci`，不执行安装脚本。核对 npm 完整性、Runtime 同名依赖及解包后的文件摘要。Windows 装配时先验证原始插件文件，再按[运行时裁剪规则](../scripts/lib/runtime-file-policy.mjs)移除类型声明等文件，逐项核对成品中保留的路径和内容。插件来源和版本见 `assembly.json` 的 `externalPackages`，实际安装锁随产品保存在 `d/.eduwork-plugin-install-lock.json`。
- 联调尚未发布的改动时，按下方命令直接构建[包目录](../scripts/packages/catalog.mjs)中的 19 个插件。入口只复制 `source-receipt.json` 中登记且摘要一致的包文件，适合复现干净的主线检出。它按各包自己的锁在临时目录执行 `npm ci`、构建及本地打包，Studio 和共享成果服务共用一次构建。请只对可信源码执行此命令。单个插件的日常修改和检查见[包开发指南](PACKAGES.md)。

[独立生产依赖锁](../third_party/dsh/candidate-v0.3.0-rc.5/desktop-plugins/)只安装第三方运行依赖。直接版本取自各开发目录的锁，更新后运行 `node --test scripts/dsh030/check.test.mjs` 核对。源码装配成功后可在 `$Plugins/development-plugins.json` 查看每组构建锁和每个本地包的摘要。依赖目录、编译器、客户端、Host、产品和桌面输出均使用新目录。开发包不替换发行用的 npm 锁。

```powershell
$Build = Join-Path $env:TEMP ('eduwork-rc5-' + [guid]::NewGuid().ToString('N'))
$Plugins = Join-Path $Build plugins
$Version = '0.4.16-dev.20261216.1'
New-Item -ItemType Directory -Path "$Build/compiler" -Force
node scripts/dsh030/prepare-plugins.mjs --runtime $DesktopRuntime --output $Plugins
Copy-Item third_party/dsh/candidate-v0.3.0-rc.5/desktop-compiler/package*.json "$Build/compiler"
npm ci --prefix "$Build/compiler" --ignore-scripts --no-audit --no-fund
node dsh-host/prepare-native.mjs --dsh030 --upstream $Upstream --output "$Build/host"
node dsh-electron/scripts/build-shell.mjs --dsh030 --pinned-dsh-source --upstream $Upstream --host "$Build/host" --runtime $DesktopRuntime --desktop-tools $Tools --output "$Build/shell"
node scripts/build-pinned-dsh-plugin-clients.mjs --dsh030-compiler "$Build/compiler" --runtime $DesktopRuntime --dependencies $Plugins --output "$Build/clients" --report "$Build/clients.json" --version $Version
node scripts/dsh030/prepare-product.mjs --runtime $DesktopRuntime --dependencies $Plugins --clients "$Build/clients" --host "$Build/host" --version $Version --output "$Build/product"
node dsh-electron/scripts/assemble-windows.mjs --dsh030 --product "$Build/product" --shell-build "$Build/shell" --electron-runtime dist/dsh030-rc5-electron/runtime --version $Version --output "$Build/electron-candidate" --no-portable-migration
```

独立开发包沿用 Studio 渲染服务的本机监听限制。在插件依赖复制到产品目录后，装配脚本按共享成果服务的实际加载路径检查渲染器，在 Windows 装配前再核验文件和回执。原始插件构建目录不变。已有开发包请重新装配。

```powershell
$env:EDUWORK_TEST_PRODUCT = (Resolve-Path "$Build/electron-candidate/resources/product").Path
node --test scripts/test/remotion-renderer-runtime.test.mjs
```

查看 `product/development-receipt.json` 和 `product/assembly.json` 核对插件、增量包及默认停用项。远程访问服务初始关闭，侧栏浏览器跟随桌面内置扩展装配。使用隔离数据验证 Host 中的实际插件状态、页面操作和重启。此入口不提供安装版、在线更新、旧数据迁移、Office Python 环境或 Codex 的可选原生程序。
