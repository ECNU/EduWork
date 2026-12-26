# 共用桌面 Host

[English](README_EN.md)

这里负责把[`config/desktop-build.json`](../config/desktop-build.json)所锁定 DSH 源码提交中的桌面 Host 适配到 Electron，供本机单用户桌面客户端使用。完整桌面构建和联调步骤见[构建指南](../docs/BUILD.md)与[DSH 0.3 联调指南](../docs/DSH-0.3.md)。

## 准备适配器

常规桌面流水线通过[`scripts/lib/pinned-source-stages.mjs`](../scripts/lib/pinned-source-stages.mjs)调用 `prepare-native.mjs`；单独准备 Host 适配器时，使用 Node 24 在仓库根目录执行：

```powershell
node dsh-host/prepare-native.mjs --upstream <pinned-source-directory> --output <new-host-directory>
```

脚本按当前锁文件校验每个导入上游源码文件的 SHA-256，使用 Node 内置 TypeScript 剥离/转换能力输出产物，无需安装 Electron 或额外编译器。输出目录必须尚不存在，产物包括：

- 桌面主进程侧模块：`host-process.mjs`、`node-environment.mjs`、`web-document.mjs`、`redacted-log.mjs`，以及 0.3 锁定基线下的 `parent-authentication.mjs`；
- 私有 `desktop-host/` 覆盖包（`lib/index.js`、`distribution-policy.patch.json`、`settings-migration.mjs`、`update-tasks.js`、`quit-inspection.js` 等）；
- 上游 MIT 许可证及记录全部输入/输出哈希与适配清单的 `receipt.json`。

核心适配范围包括：

- **父进程认证与启动缓冲**：复用上游桌面父进程认证（桌面端关闭浏览器令牌登录和自动开浏览器），在 0.3 下保留启动期保活缓冲（`desktop-keep-alive.mjs`）。
- **私有启动引导（bootstrap）**：通过 stdin 的单行 JSON（上限 2,048 字节）向 Host 传递可选桌面引导信息，凭据不进入命令行参数、环境变量、回执或浏览器状态。
- **Node 运行环境隔离**：内置 Node 模式（`electronNode: true`）复用上游 `desktopNodeEnvironment`；独立随包 Node 模式显式清除 `ELECTRON_RUN_AS_NODE`，避免外部 Electron 工具误入 Node 模式。
- **脱敏日志与错误诊断**：对 Host 的 stdout/stderr 与 IPC 致命错误做脱敏与有界缓冲（`redacted-log.mjs`），向桌面主进程汇报生命周期故障。
- **产品配置与退出边界**：保留产品配置迁移（`settings-migration.mjs`）、发行版隐私策略覆盖（`distribution-policy.patch.json`）、前置更新准入钩子与冷会话定时任务退出检查。

## 验证

不依赖上游源码检出的基础单测：

```powershell
node --test dsh-host/test/native-030.test.mjs dsh-host/test/product-profile.test.mjs dsh-host/test/quit-inspection.test.mjs
```

如需在本地校验上游源码哈希与生成产物，按[DSH 0.3 联调指南](../docs/DSH-0.3.md#windows-桌面联调)准备锁定提交源码后设置环境变量再运行：

```powershell
$env:EDUWORK_TEST_DSH030_UPSTREAM = '<pinned-source-directory>'
node --test dsh-host/test/native-030.test.mjs
```

> 历史兼容说明：目录内保留的 `prepare.mjs` 与 `test/prepare.test.mjs` 仅用于历史 DSH `0.1.5-rc.2` 兼容测试，不再用于当前桌面构建流水线。

产品 Profile、机构登录、预览与原生窗口需在装配后的完整候选包上另行验收。生成的适配器、日志、Profile 与用户凭据仅放入被忽略的构建或测试目录。
