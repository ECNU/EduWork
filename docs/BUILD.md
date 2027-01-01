# 构建 EduWork

本指南面向本机开发和桌面候选构建。桌面包由 Node.js 阶段流水线统一编排；Windows x64、Linux x64、macOS arm64 与 macOS x64 分别使用对应平台的工具和原生资源。

## 选择入口

| 场景 | 入口 | 产物 |
| --- | --- | --- |
| 本机开发 | `node scripts/local-desktop-pipeline.mjs` | 当前平台的开发包，可选择安装 |
| DSH 0.4 插件联调 | [独立 npm Runtime 和 Web 验证](DSH-0.4.md) | 临时 Web 环境和插件兼容性报告 |
| Linux x64 | `node scripts/ci-eduwork-linux-release.mjs` | Linux x64 AppImage 与校验和 |
| PR 与 `main` 更新 | `validate-local-web.yml` 和 `packages.yml` | 源码检查、按变更范围执行的 Web 装配和 npm 包检查 |
| 桌面开发包 | 在 Actions 中手动运行 **Build desktop apps**（`development-desktop.yml`），选择分支和 `platform` | 所选平台的开发包与验收报告 artifact |
| 手动候选 | `desktop-candidates.yml`，选择 `node` | 双平台候选 artifact；经授权可发布 GitHub Release |

手动候选使用 Product SemVer：`X.Y.Z` 为 stable，`X.Y.Z-alpha.N`、`-beta.N`、`-rc.N` 和 `-dev.YYYYMMDD.N` 为预发布。本 PR 不修改产品版本。发布说明须先经项目负责人确认并保存为 `docs/releases/<版本>.md`；CI 只读取该文件。发布须从 main 构建，两个平台都完成验收。[发行指南](RELEASE.md)说明后续人工验收和发布授权。

合入 `main` 后不会自动生成桌面开发包。需要实测时，在工作流中选择 `main` 或开发分支。默认 `platform=both` 构建 Windows x64 和 macOS 双架构，也可单选 `windows`、`linux`、`macos`、`macos-arm64` 或 `macos-x64`。开发包无需发行说明，也不会创建 Release。

Windows 迁移开发可手动运行 `development-desktop.yml`，选择实现分支、`platform=windows` 并勾选 `windows_installed_candidate` 或 `windows_installer_candidate`。流水线先构建并检查便携包启动，再复用同一批输入组装 `installed` 布局。勾选 `windows_installed_candidate` 时，程序与源码身份回执上传为 `windows-installed-candidate` artifact（保留 7 天）。下载后运行 `electron-candidate/EduWork-Electron.exe`，验收旧数据迁入、凭据解密和冷启动。回执将这些安装版运行验收标为未执行。

勾选 `windows_installer_candidate` 时，流水线用锁定的 electron-builder 和 NSIS 生成按用户安装的安装器，上传为 `windows-installer-candidate` artifact（保留 7 天）。开发和正式安装器打包前均检查 electron-builder 的实装版本、本地锁定版本和锁定 DSH 提交的 `pnpm-lock.yaml` 桌面条目一致。安装器默认装到 `%LOCALAPPDATA%\Programs\EduWork\<发行标识>`，数据存于 `%LOCALAPPDATA%\EduWork\<发行标识>`，默认卸载保留数据。验收可用 `installed_update_url` 指定 HTTPS 静态源；配置更新源后，artifact 另含通道文件和 `.blockmap`。

Windows 安装版使用 `electron-updater`。正式公版 Windows 构建在便携启动验收后，用同一批输入生成安装器，再在同一 Windows runner 静默按用户安装、用隔离数据目录启动并卸载。构建校验对应的通道文件（稳定版为 `latest.yml`，`-dev` 版为 `dev.yml`）是否与实际安装器一致。

公版和机构版的 Windows 安装版使用相同的 DSH 0.3 npm 装配校验和 ASAR 封装流程。机构从已签名便携包派生安装版时，应在独立副本中写入安装版配置，然后调用 `dsh-electron/scripts/assemble-windows.mjs` 的 `finalizeWindowsInstalledLayout({ output, upstream, version, distribution })`。其中 `output` 指向安装版副本，`upstream` 指向锁定的 DSH 源码检出。该步骤将运行时封装到 `resources/product/app.asar`，逐字节核对保留在 `app.asar.unpacked/dsh/` 下的原生文件，再更新 `release.json` 并生成安装清单。独立验收副本也要执行相同步骤。便携包继续保留 `resources/product/d/`。

Windows 便携版继续使用 Go 更新器，不会请求安装器通道文件或 `.blockmap`。公版 Windows 正式 Release 同时附带便携版和安装版更新资产；发布任务在无 npm 依赖的发布 job 校验固定文件名、回执字节数及 SHA-256。`ps1` 路径不能发布公版 Windows 候选。渠道和发布要求见[更新指南](UPDATES.md)。

## CI 检查范围

PR 和 `main` 更新共用 `scripts/ci-changes.mjs` 判断变更范围。普通文档、网站、更新清单、独立 npm 包源码，以及只刷新时间和源码哈希的 `source-receipt.json`，不会触发产品装配。产品锁、Host、桌面外壳、Skill、资源、构建脚本和 CI 配置变化仍执行 Web 装配，PR 另按范围执行 DSH 集成检查。未知路径或无法取得比较基准时执行完整检查。

源码、收据格式和版本、文档检查始终保留。独立包执行对应的检查与打包；DSH 集成还覆盖直接读取源码的桌宠、memory、Studio、OIDC、mail、文献探针和各包 manifest。Windows 打包直接读取的语音模型清单变化也会触发装配。判断、必要任务失败或异常取消都会使结果检查失败。手动验证和正式候选继续执行完整检查，平台矩阵与发布流程保持一致。

## 本机构建

机构发行可在 `edition/distribution.json` 中用 `excludedOptionalBundles` 声明本次不预装的可选插件，例如 `["@eduwork/dsh-remote-access"]`。装配时不复制对应 npm 包、不注册其默认入口，并在回执记录排除项；不会写入运行时禁用策略，用户仍可通过 DSH 的插件管理自行安装。仅允许排除公版明确列为可选的独立 bundle，核心组件和其他保留包依赖的 bundle 不能排除。npm 输入锁及其哈希仍完整校验，共享依赖保留。

预装插件的首次默认开关使用 `extensionDefaults`：公版在 `config/distributions/generic.json` 中定义，机构可在 `edition/distribution.json` 中覆盖。例如：

```json
{
  "extensionDefaults": {
    "@eduwork/dsh-side-chat": true,
    "@eduwork/dsh-mail": false,
    "@eduwork/dsh-annotation": false
  }
}
```

仅接受[扩展目录](../dsh-plugins/client-ui-extensions/lib/catalog.js)中且已取得 npm 精确锁的包名及布尔值。未指定时沿用目录默认值；排除的包不会显示。用户可在“插件 → EduWork 扩展”中随时启停。默认值只初始化尚无选择的功能，不覆盖已有用户的启停状态；设置页中的邮箱收取、远控连接、桌宠显示等开关保持独立。装配回执记录 `optionalBundles`、`disabledByDefaultBundles`，不修改已发布 npm 包的内容。

准备 Git、Node.js 24.22.3 和 Go 1.26.6。Windows 还需 Visual Studio 2022 Build Tools、x64 C++ 工具链、Windows SDK SignTool 和 VC++ Redist 输入；macOS 需 Xcode Command Line Tools 和 Python 3.10 或更新版本来制作 DMG。构建机要能访问锁定的 npm、GitHub 和原生资源。当前 Mac 为 macOS 27.0；macOS 15.4.1 与 27.0 的 Apple Silicon 候选装配和启动已有验证记录，实际覆盖范围以各次回执为准。

Node 安全版本以 [运行时清单](../dsh-desktop/internal/productruntime/builtin/node-runtime-manifest.json) 为准；构建机、随包 Node 和 Host 回执必须匹配。升级 Node 后需重新准备 Host 与桌面壳，不能复用旧版本回执。下载资源继续核对清单中的官方 SHA-256，整包验收会再次检查实际携带的 Node 版本。机构仓升级公版锁时，也要同步其构建机与 CI 的 Node 版本。

在仓库根目录运行：

```sh
node scripts/local-desktop-pipeline.mjs
```

入口从 `source-receipt.json` 取得基础版本并生成开发版，构建、检查并安装当前平台应用。`--skip-install` 只构建，`--install-root <目录>` 改变安装位置，`--workspace <目录>` 指定构建工作区。

### Linux x64 AppImage

正常用户首次成功运行打包后的 AppImage 时，会在用户的应用菜单里登记桌面入口。移动或重命名文件后，退出原程序，从新位置再启动一次即可更新入口。已有自定义菜单项会保留。应用菜单、图标和启动链接按发行标识分开存放，不占用系统的 `dsh` 命令。

**公版应用内更新**　公版发布包从 GitHub 公开 API 匿名查询所选渠道。稳定版只检查正式标签，开发预览只检查 `dev.YYYYMMDD.N` 预发布。只选择版本号更高且有完整 AppImage 和校验文件的版本。下载地址根据固定仓库、标签及文件名生成。下载时和安装前均核对 GitHub 返回的 SHA-256，缺少摘要时拒绝安装。普通账号在可写目录中运行自己拥有的 AppImage 才能替换，其他情况下仍可手动下载。关闭软件检查不会停用配置或技能更新。

**机构发行**　单独调用 `dsh-electron/scripts/assemble-linux.mjs` 时，通过 `--appimage-update-url` 指定发行方控制的 HTTPS 目录，与公版 GitHub 模式互斥。仅接受已通过身份核验的 npm 装配。启用后，`scripts/package-linux-appimage.mjs` 在新输出目录生成 `stable-linux.yml` 或 `develop-linux.yml`，包含同目录 AppImage 的版本、大小和 SHA-512。发行方独立投送，先放置已验收的整包再更新对应清单。打包不会上传文件。

两个渠道独立。用户分别确认下载和重启，当前使用整包。旧文件所在目录须可写且支持硬链接。安装交接失败时保留旧程序，此保护不覆盖新版首次启动后的故障。

公版候选工作流选择 `with-linux` 时，在原有 Windows 和两种 macOS 架构之外构建 Linux x64。默认 `both` 范围不变。单选 `linux` 可独立诊断，不能单独发布。选择 Linux 后必须通过 Ubuntu 24.04 实机首启及沙箱验收，发布任务核对同一提交、版本、DSH、说明、校验和和验收记录。

开发构建默认关闭版本查询。手动运行 Build desktop apps，选 `linux` 并勾选 `linux_update_candidate` 可验证公版的应用菜单和更新面板。要演练完整升级，请用低于当前稳定版的开发版本号，并填写已核验的稳定版 AppImage 摘要 `linux_upgrade_sha256`。验收在隔离副本中下载整包、复核摘要、确认重启并检查新进程和原配置。原构建产物保持不变。

在 Build desktop apps 手工选择 Linux 并勾选 `linux_update_candidate` 可验收公版更新面板。此测试包不能用于发布。常规隔离开发构建关闭更新。

使用锁定源码和 Electron shell，产物为 `EduWork-<版本>-linux-x86_64.AppImage` 及其 `.sha256` 文件。AppImage 打包工具按 `config/appimage.lock.json` 下载并校验。下列命令仅构建隔离开发包。

```sh
node scripts/ci-eduwork-linux-release.mjs \
  --core-root . --edition-root . \
  --distribution-config config/distributions/generic.json \
  --version 0.4.15-dev.20261203.1 --development \
  --output ./dist/eduwork-linux-dev
```

AppImage 运行目录只读，用户数据写入 `~/.config/eduwork-electron`。启动器保留 Electron 默认沙箱，拒绝 `--no-sandbox` 和 `--disable-gpu-sandbox`；不会根据 AppArmor 开关关闭沙箱，也不会修改系统安全策略。系统须允许应用使用用户命名空间，并提供可用的 Secret Service。启动失败时保留 Electron 原始错误及退出码，并在终端给出兼容性提示；从桌面启动无法看到日志时，请在终端运行 AppImage 检查错误。

Ubuntu 等启用 `apparmor_restrict_unprivileged_userns` 的环境需要管理员配置适用于该应用的 AppArmor `userns` 策略；开关值本身不决定能否启动，有授权策略时仍可使用沙箱。请勿通过全局关闭 AppArmor、调整全局安全开关或禁用 Electron 沙箱绕过限制。便携 AppImage 不安装特权 setuid helper。

Linux 流水线在装配后必须完成独立的最终 AppImage 验收，之后才写入 `publish/`。本机需安装 `xvfb-run`/Xvfb、`xauth`、`dbus-run-session`、`gnome-keyring-daemon`、`gdbus`、`bubblewrap`、`unshare` 和 FUSE 运行依赖。验收创建隔离 X11、D-Bus、临时密钥环和 XDG 目录，直接运行最终 AppImage，检查主界面、Host 设置接口、渲染进程沙箱以及首次配置的模板值及全部示例文件的哈希。另一轮在私有 namespace 中禁用嵌套用户命名空间、模拟 AppArmor 限制值为 `1`，检查同一 AppImage 的解包运行路径会失败、返回兼容性提示且不初始化配置。这是受限内核条件验收，不等同于所有发行版 AppArmor 策略验收。

`appimage-assembly-v1` 仍仅标识装配回执；独立的 `linux-appimage-startup-v1` 回执绑定源码身份和最终产物 SHA-256，缺少依赖、超时或任一检查失败均阻止暂存交付。原始日志与测试配置留在构建目录的 `acceptance/`，可公开摘要位于 `evidence-public/linux-appimage-acceptance.json`。Ubuntu CI 只为该验收进程显式加载临时 AppArmor profile，结束后移除，不改变主机全局限制。

已有实际启动验证范围为 Fedora x86-64、X11 虚拟显示、禁用 GPU 渲染且保持 Electron 沙箱；真实显卡、Wayland、其他发行版及机构登录仍需单独验收。Windows/macOS 的启动、发布门槛和便携更新行为不受此 Linux 验收影响。

Linux 入口会先检查构建 Node 版本是否符合运行时清单。已有 DSH 源码检出时，可通过 `--upstream-source <目录>` 复用；流水线会核对锁定提交，并在新构建目录克隆源码。`--cache-root <目录>` 可复用经过哈希校验的下载缓存。更换产品源码后须使用新的输出目录，不手工修改构建断点中的源码身份或成功记录。

macOS 开发包安装为 `EduWork Alpha.app`（机构版为 `EduWork-ECNU Alpha.app`），与归档中的应用名称一致，已有安装不会被覆盖。开发时可使用 `--no-verify-snapshot` 构建未提交工作树；该选项仅跳过冻结 receipt 的一致性校验，源码与私有配置审计仍会执行，回执记录快照校验未执行。正式候选要求已校验的源码快照。

如需只生成某个平台的开发包，在对应系统上运行：

```sh
node scripts/ci-eduwork-windows-release.mjs --core-root . --edition-root . --distribution-config config/distributions/generic.json --version X.Y.Z-dev.YYYYMMDD.N --development --output ../eduwork-windows-dev
node scripts/ci-eduwork-macos-release.mjs --core-root . --edition-root . --distribution-config config/distributions/generic.json --version X.Y.Z-dev.YYYYMMDD.N --development --output ../eduwork-macos-dev
```

将示例版本替换为实际版本，输出目录须尚不存在。`publish/` 保存 ZIP、校验和与回执。上述命令还会生成 macOS DMG 或 Windows 便携包。`evidence-public/` 保存可公开的检查报告。开发包只上传 artifact，不创建 Release。

`development-desktop.yml` 默认从 macOS ZIP 解压应用并完成签名、原生运行时和真实启动验收，省去制作 DMG 的步骤。手动运行时勾选 `macos_dmg` 可额外生成并校验安装镜像。命令行的 `--zip-only` 仅适用于无增量基包的公版开发构建。发布候选和机构版仍需制作并挂载校验 DMG。

macOS 启动验收从启动应用到显示「新建会话」和产品标题共用 3 分钟。窗口地址可见时应用仍可能在初始化。后续交互沿用每项 20 秒的默认等待上限。

当前 macOS 包与原 PowerShell 流程一样，仅使用本地 ad-hoc 签名，不需要 Developer ID 证书或公证。首次打开时可能需要在系统“隐私与安全性”中手动允许。后续若要取消这一步，需在受保护的发行环境中完成 Developer ID 签名、公证，并在目标系统验收 Gatekeeper；仅重新打包 DMG 不会解决信任提示。见 [macOS 支持](MACOS.md)。

## 候选构建做什么

当前内核、迁移规则及保留的适配见 [DSH 0.2.2 集成说明](CORE-022.md)。

本机开发包、手动开发包和手动候选的 Node 入口都按 `config/desktop-build.json` 选择同一锁定组合：从已校验的 npm 包准备 DSH `0.3.0-rc.5` Runtime 和 18 个独立插件包，从锁定的上游提交构建 Host、Electron 壳，并构建产品专属扩展，然后安装平台原生资源、打包并启动归档中的应用。独立插件不在产品装配时重建或覆盖；其版本、来源与内容校验见[包维护与发布](PACKAGES.md#客户端装配)。保留的 PowerShell 候选也使用该组合；Node 负责阶段依赖、缓存和回执，不调用 PowerShell 脚本。[流程图](assets/build-pipeline.svg)和[流水线提案](proposals/build-pipeline-stages/README.md)给出阶段关系。

稳定版要求 Windows 更新契约及 macOS Sparkle 配置；用户可在设置中控制软件更新，预发布沿用用户选择。候选的 Windows ZIP 与安装包、macOS ZIP 与 DMG 都会校验哈希、归档内容和启动结果。macOS DMG 从通过 ZIP 验收的同一应用生成，挂载只读镜像后核对应用签名与内容。签名仍是 ad-hoc；系统权限、机构登录、升级体验等人工验收见 [发行指南](RELEASE.md)。

机构版使用相同 Node 入口，先检出 `core.lock.json` 指定的公版提交，再传入机构仓的 `--edition-root` 与 `--distribution-config edition/distribution.json`。公版构建跳过机构专属检查；机构版候选读取 `edition/desktop-build.json` 指定的签名配置描述文件，并检查首次启动激活。旧 PowerShell 候选另在配置了 `validationScript` 时执行机构仓的脚本；Node 流程不依赖该 PowerShell 文件，也不会把未执行的私有脚本记为已验收。私有配置和凭据留在机构仓或受保护的环境中，不写入公版源码。见[首次启动获取签名配置](PUBLISHER_BOOTSTRAP.md)。

两端组装 product 时共用一份运行时文件精简规则：源码映射、调试符号和 Python 字节码及缓存沿用 Windows 原有规则，扩展到两端；其余删除类别为 TypeScript 声明（保留 typescript 包）及构建缓存、非目标平台的 LibreOffice 和 node-pty 资源、fs-ext 编译输出和工程文件、Domino 测试资料及 Koffi 导入库。未识别的文件保留，删除统计记在 release 回执的 `runtimeFiles` 中。

### 电脑操作和 Office 原生预览

DSH 0.3 的 Windows 和 macOS 桌面构建从锁定的上游 Git 提交编译共享画面模块，需保留源码检出的 Git 对象。Windows 还会编译窗口采集助手，macOS 使用上游随包提供的签名助手。编译输入和结果记录在桌面外壳的 `source-receipt.json` 中。

每个 macOS 包都包含两套原厂签名的采集应用。装配、外层签名后和解压验收时均核验两套应用。发行方可从 `dsh-electron/scripts/frame-natives.mjs` 调用 `verifyMacCapture(runtime)`，传入实际的 `Contents/Resources/product/d` 目录。返回的两条记录包含相对该目录的应用路径、平台、签名团队、应用目录摘要和两个二进制摘要。发行方签名时应保留这两套原件，避免改变系统授权身份。

自动检查会加载模块、建立本机连接并关闭，不采集屏幕。发行验收时，另用测试窗口检查电脑操作的首帧、窗口内容变化和关闭，再用样例文档检查 Office 原生预览的翻页、切换和关闭。关闭 GPU 加速或拒绝权限时，确认原有预览回退和普通会话可用。

## 依赖与复用

桌面开发包与发布候选默认使用同一 DSH `0.2.2-rc.3` 配方。两者的区别是产品版本、发布说明和交付方式：开发包只保留 artifact；手动候选可在核对后发布 GitHub Release。产品版本与 DSH 版本分别记录，不会因为输入一个新产品版本就自动升级 DSH。旧 `--recipe npm` 配方及 `ci-eduwork-windows-release.ps1` / `ci-eduwork-macos-release.ps1` 已退役，会在构建前报错；`build-desktop-candidate.ps1` 使用锁定源码路线，仍可使用。请使用本文的 Node.js 入口；不指定配方或使用 `--recipe pinned-source` 均可。当前路线仍通过 npm 装配锁定的 Runtime 和已发布插件。旧 `build-shell.mjs` 调用须改为带 `--pinned-dsh-source --runtime <目录> --desktop-tools <目录>` 的入口。

候选流水线通过 `--reuse-workspace` 复用工作区，按阶段参数、输入和产物摘要决定是否重跑。`--jobs N` 控制并发，`--cache-root <目录>` 指定原生资源缓存；缓存命中后仍校验锁定哈希。上游升级需要同步更新依赖锁、Host 源码锚点、插件适配和验收回执，不能只修改版本字符串。

工作区同时绑定公版与机构版的实际源码文件哈希、receipt 哈希及 Git 提交；任一输入变化后须选择新的工作区。`dist`、`node_modules` 等生成目录使用源码审计的统一排除规则，不影响复用；旧版未记录源码身份的 checkpoint 也须更换工作区。

组装产品时不带运行时用不到的包：DSH 的 Typert 生成器与测试工具、产品未启用的实验性语音输入（SenseVoice）、文献检索只抽文字时不需要的 canvas，以及 Studio 用 webpack 打包时不需要的 rspack。只被这些包依赖的包一并去掉，完整清单记在 `assembly.json` 的 `omittedPackages` 中。Remotion 读取视频工程的 tsconfig 时会用到 TypeScript，因此保留。为避免启动时加载 rspack，对 Remotion 打包器应用了一个按 SHA-256 校验的补丁，记录在 `runtimePatches` 中。两端的 Electron 只保留中文和英文资源，其他系统语言下 Chromium 自带的菜单和对话框显示英文；macOS 不带只供嵌入 Python 使用的 libpython。

产品装配另对锁定的 DSH client-modules 应用 `client-module-ctime-only-rebuild-v1`：旧更新器清理硬链接备份时，文件 ctime 会变化，但 mtime 和内容不变，此时不应触发插件重载。输入版本与完整 SHA-256 均受校验，输出摘要记录在 `assembly.json.runtimePatches`。正常构建更新时间或真实内容变化仍会重载；更换上游版本后须复核或移除此适配。首次升级验收要求见[更新指南](UPDATES.md#ci-产物与发行验收)。

## Web 构建

需要单独检查 Web 时运行：

```sh
node scripts/ci-eduwork-web.mjs --core-root . --edition-root . --distribution-config config/distributions/generic.json --verify-snapshot --output ./dist/verify-generic
```

机构版先检出其 `core.lock.json` 指定的公版提交，再传入机构根目录和 `edition/distribution.json`。`--build-only` 只做源码、依赖和构建检查；Web 构建不产生桌面安装包。私有本机 Web 配置与 Office、媒体资源准备见 [Artifact Services 平台要求](../packages/dsh-knowledge-studio/packages/artifact-services/docs/PLATFORMS.md)。

## 旧版 PowerShell 流程（待移除）

`desktop-candidates.yml` 暂保留 `ps1` 选项，供已有候选与回执对照；它调用 `scripts/build-desktop-candidate.ps1`。日常构建和新候选优先使用上面的 Node 入口。

旧的静态机构配置重装配脚本 `scripts/configure-desktop-archive.ps1` 仍可处理已经验收的 Windows ZIP。它会改变原包并重新计算哈希，因此机构发布优先使用[签名配置首次启动获取](PUBLISHER_BOOTSTRAP.md)。
