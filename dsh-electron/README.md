# EduWork 官方 Electron 桌面集成

[English](README_EN.md)

这里提供 EduWork 的 Electron 桌面外壳与跨平台装配入口。`dsh-desktop/` 保留 Windows 便携更新器、解压器及安装/迁移相关的 Go 辅助程序；桌面 Host 适配位于 `../dsh-host/`。

桌面内核、Web 客户端、Desktop Host 与 Electron 桌面模块均按[`config/desktop-build.json`](../config/desktop-build.json)指定的锁文件派生，由[`scripts/lib/pinned-source-stages.mjs`](../scripts/lib/pinned-source-stages.mjs)统一编排（当前锁定版本与联调流程见[构建指南](../docs/BUILD.md)和[DSH 0.3 联调指南](../docs/DSH-0.3.md)）。桌面壳复用上游窗口工厂、预加载桥接、隔离浏览器 guest、快捷键、目录选择、主题与语言同步、Host 生命周期、退出确认和故障恢复；输入哈希与产品适配记录在构建回执中，不修改上游源码缓存。

产品适配保留机构登录与系统加密凭据、安装版/便携版更新、签名配置与技能更新、任务通知和 Studio。麦克风权限沿用上游主窗口、主框架和系统授权检查，其他权限默认拒绝，仅允许应用主框架写剪贴板。外部网页使用隔离的原生浏览器，不绕过站点 CSP 或 `X-Frame-Options`。故障恢复提供退出与重启，不提供会关闭发行版必要插件的“禁用全部插件”。这不是官方安装包的重打包，也不继承其签名。

联网搜索、交互浏览器、Studio 导出和视频渲染都把 EduWork 自身的可执行文件当作 Chromium 启动，发行包不再另带浏览器。入口[`desktop-main.mjs`](src/desktop-main.mjs)在任何桌面模块运行前分流：带 `--remote-debugging-pipe`（Playwright），或同时带 `--remote-debugging-port` 与 `--enable-automation`（Remotion）时，进入[自动化浏览器](src/automation-browser.mjs)模式。该进程不占单实例锁，不读写应用配置，只使用调用方给出的 `--user-data-dir`。主进程用窗口和会话分区实现浏览器级 CDP，页面命令经 `webContents.debugger` 转发；Playwright 走管道，Remotion 走只监听 `127.0.0.1`、路径带随机令牌的 WebSocket，不开启 Chromium 自身的调试端口。网页权限请求一律拒绝（剪贴板写入和全屏除外），不发送客户端证书，下载一律取消，User-Agent 与 Chrome 相同。只带 `--remote-debugging-port` 的启动仍是普通桌面程序，供窗口验收使用。

启动页在产品名称上方显示安装包内的 Logo，沿用上游加载进度与失败提示。首次配置下载和旧版迁移也使用这个主窗口，完成后继续进入工作台。准备阶段跟随系统外观，主题设置加载后由 DSH 接管。Logo 在 Host 和插件就绪前即可显示，不需要联网；图标不可用时仍显示产品名称。

macOS 的运行中 Dock 图标和下次启动页的图标跟随红／蓝配色。启动配色缓存保存在应用用户数据目录的 `visual-style.json`，不修改应用包或签名。Dock 原生插件在应用退出后继续读取这份缓存，保留所选配色。访达和启动台保留默认品牌图标；台前调度不保证同步。首次升级到带 Dock 插件的版本后，若已固定的图标仍恢复默认色，将应用从 Dock 移除后重新加入，以加载插件。

## 构建入口

完整的本机开发包与跨平台测试包统一使用[构建指南](../docs/BUILD.md)中的 Node.js 流水线入口：

```sh
# 本机开发包（构建、检查并可选安装当前平台应用）
node scripts/local-desktop-pipeline.mjs

# 指定平台隔离开发包（不创建 Release，输出目录须尚不存在）
node scripts/ci-eduwork-windows-release.mjs --core-root . --edition-root . --distribution-config config/distributions/generic.json --version X.Y.Z-dev.YYYYMMDD.N --development --output ../eduwork-windows-dev
node scripts/ci-eduwork-macos-release.mjs --core-root . --edition-root . --distribution-config config/distributions/generic.json --version X.Y.Z-dev.YYYYMMDD.N --development --output ../eduwork-macos-dev
node scripts/ci-eduwork-linux-release.mjs --core-root . --edition-root . --distribution-config config/distributions/generic.json --version X.Y.Z-dev.YYYYMMDD.N --development --output ../eduwork-linux-dev
```

单独构建和探针验证桌面壳时，使用 `--pinned-dsh-source` 入口（旧非锁定源码构建入口已退役），需传入同一锁文件准备好的上游源码、Host、npm Runtime 与 `desktop-tools`：

```powershell
node dsh-electron/scripts/build-shell.mjs --pinned-dsh-source --upstream $Upstream --host $HostBuild --runtime $Runtime --desktop-tools $DesktopTools --output $ShellBuild
node dsh-electron/scripts/probe-native-desktop.mjs --shell $ShellBuild --runtime $Runtime --desktop-tools $DesktopTools --electron $ElectronExecutable --output $Evidence
```

`$ElectronExecutable` 必须是原始 Electron runtime 的可执行文件，不能使用已打包应用的 EXE；输出目录必须尚不存在。[源码候选资格检查](../.github/workflows/validate-pinned-dsh-source.yml)在 Windows/macOS 上启动真实 Electron 验证预加载桥接、受防嵌入保护页面、权限边界与生命周期；[双平台桌面包 CI](../.github/workflows/development-desktop.yml)与[候选发布工作流](../.github/workflows/desktop-candidates.yml)另行检查完整归档、安装包、原生运行时与启动。真实机构登录、系统录音授权、实际升级及 macOS 人工交互仍须另行验收。

## 本机数据与更新

每个发行版独立使用应用标识、浏览器缓存、DSH 数据和凭据。各平台与安装形态的数据根目录由[`src/desktop-paths.mjs`](src/desktop-paths.mjs)统一解析：

- **Windows 标准安装版**（`dataLayout: "installed"`）：程序默认安装到 `%LOCALAPPDATA%\Programs\EduWork\<发行标识>`，个人数据分离存放在 `%LOCALAPPDATA%\EduWork\<发行标识>`，更新或默认卸载不触碰个人数据；使用 `electron-updater`（通道清单与 `.blockmap` 增量）更新，详见[更新指南](../docs/UPDATES.md)。
- **Windows 便携版**：数据存放在 `<安装目录>/data/<发行名>-electron/{dsh,browser,logs}`（系统加密凭据单独保存在 `browser` 目录）。通过[便携更新适配器](src/portable-updates.mjs)调用 Go 便携更新器，并支持一键迁移至标准安装版（`src/portable-import.mjs`、`src/first-run.mjs`）；普通启动不会自动扫描其他安装目录。
- **macOS**：数据位于系统应用数据目录下的 `<发行名>-electron`，使用 Sparkle 更新，详见[macOS 支持](../docs/MACOS.md)与[macOS 更新](../docs/MACOS_UPDATES.md)。
- **Linux AppImage**：只读运行镜像，用户数据位于 `~/.config/eduwork-electron`，详见[构建指南 · Linux x64 AppImage](../docs/BUILD.md#linux-x64-appimage)。

启用软件更新后，客户端启动时检查一次，运行期间默认每 4 小时检查新版，驻留托盘时也生效。睡眠唤醒时会判断是否需要补查；网络状态在主进程每分钟读取一次，恢复联网后补做已到期或失败的检查。失败后有限退避重试，短时间的重复触发会合并。正在下载、等待安装或退出时暂停自动检查；关闭软件更新开关后停止自动检查，手动检查入口保持原有行为。配置和 Skills 更新继续使用各自的开关与检查流程。

任务提醒与托盘待处理菜单见[桌面通知](../docs/DESKTOP_NOTIFICATIONS.md)。事件处理由公版实现，机构版共用；原生通知需按平台验收。

## 验证入口

日常单元测试（无需完整候选包）：

```powershell
node --test dsh-electron/tests/desktop-paths.test.mjs dsh-electron/tests/native-vault.test.mjs dsh-electron/tests/lifecycle.test.mjs dsh-electron/tests/media-transport.test.mjs dsh-host/test/product-profile.test.mjs
```

已装配桌面包的启动烟测与专项检查（DSH 0.3 独立联调入口见[DSH 0.3 联调指南](../docs/DSH-0.3.md)）：

```powershell
node dsh-electron/tests/desktop-smoke.mjs --shell electron --product $Product --cdp http://127.0.0.1:9333 --data-root $TestData --evidence $Evidence
```

- 窗口验收可用 `--remote-debugging-port=9333 --remote-debugging-address=127.0.0.1` 显式开启本机调试端口（默认不开放）；`EDUWORK_DESKTOP_TEST_DATA_ROOT` 可将合成数据隔离在验收目录。
- 真实文件预览与上传检查脚本为 `tests/desktop-preview-acceptance.mjs`；OIDC 系统加密与 Host 联合测试见[测试说明](tests/oidc-native-vault.md)。实际通过范围及限制随对应发行的验收回执记录，源码仓不保留内部测试日志或用户数据。
- 普通网页链接由系统浏览器打开，应用窗口保持在本机工作台。`dsh-electron/tests/external-navigation.electron.mjs` 使用真实 Electron 隐藏测试页面验证同窗口/新窗口链接并捕获浏览器启动调用，无需远程调试端口；静态导航策略另有 `external-navigation.test.mjs`。
- macOS 配色与原生 Dock 插件检查：使用 Electron 运行 `dsh-electron/tests/dock-theme.electron.mjs`（覆盖隔离预加载、红蓝切换、启动配色缓存与不可信消息拒绝），使用 `node --test dsh-electron/tests/dock-plugin.test.mjs` 编译并验证退出后的原生 Dock 插件（需要 Xcode Command Line Tools）。
