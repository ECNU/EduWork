# DSH 0.4 桌面开发验证

[适配总单](https://github.com/ECNU/EduWork/issues/574) · [正式构建流程](BUILD.md)

此入口只在独立目录编译和测试 Electron 与 Host。默认构建仍使用原有发行锁。请保持用户数据目录与测试目录分离，不要用测试壳打开实际旧库。

## 输入

在仓库根目录执行 `node scripts/desktop-build-plan.mjs --core . --version 0.5.3-dev.20270102.1 --dsh-version 0.4.0-rc.2` 可检查开发输入。版本号仅作示例。命令会核对指定的源码提交和 npm 锁摘要，输出开发专用构建计划，关闭自动更新。省略 `--dsh-version` 时继续使用默认发行配方。

- Node.js 24.22.3，DSH 源码提交 `29eacede0b60be1d4943f53ab40854d55a207ffd`，对应 0.4.0-rc.2。
- 通过 [#575](https://github.com/ECNU/EduWork/issues/575) 的 0.4 开发锁准备的原始 npm Runtime。Web 和桌面使用两个不同目录。原始 Runtime 的安装锁、版本和 app-boot 摘要均会核对。
- 使用本仓库 [桌面工具锁](../third_party/dsh/candidate-v0.4.0-rc.2/desktop-probe/package-lock.json) 安装构建工具。另备与平台、架构匹配的 Electron 44.11.5 可执行文件，解压前应对照 electron 包提供的 checksums.json 校验归档。
- Windows 和 macOS 需要本机 C++ 工具链。保留上游的 `apps/desktop/native/shared-texture`、`apps/desktop/scripts` 和 `packages/shared-texture/frame-forwarding/native`。构建会按[画面模块输入锁](../third_party/dsh/candidate-v0.4.0-rc.2/frame-native-inputs.json)核对源码，在空目录编译三个原生模块。Windows x64 复用 rc.2 随附的采集助手，加载助手无需启用自动电脑操作插件。

## 编译与启动

### 从当前源码编译开发版组件

在干净检出中，使用上面固定的 Node 和上游源码。将工作目录放在本仓库和上游目录之外，父目录必须存在。下面的示例版本号可换成同格式的开发版号。

```sh
node scripts/dsh040/desktop-stages.mjs --source-services --upstream ../deepseek-harness --workspace ../desktop040 --version 0.5.3-dev.20270102.1
```

`--source-services` 从当前 Studio 工作区复制共享服务到独立目录，使用锁定编译器生成媒体模板。它与[指定已安装依赖](DSH-0.4.md)的 `--dependencies` 互斥。检查输出目录里的 `receipt.json`、`client-build.json` 和 `shell/source-receipt.json`，确认产品版本、引擎、两项补丁及 Host 提交。该命令编译 Runtime、内置客户端、Host 和 Electron 壳，不产生用户安装包，不能用于发布。

指向 main 和 0.4 集成分支的 PR 均运行 Ubuntu、Windows 的 Web 验证。手动运行 [DSH 0.4 development Runtime](../.github/workflows/validate-dsh040.yml) 时，勾选 `desktop` 可加跑 Windows、Mac ARM 和 Intel 的组件编译。只上传检查回执，公版默认构建不受影响。

### 单独检查 Electron 启动

在仓库根目录执行。下面使用 `dist/tools040` 作为桌面工具目录，请先将 desktop-probe 的 package.json 和 package-lock.json 复制到这个新目录。将 `upstream` 和 `path/to/electron` 替换为源码和可执行文件的实际路径。其余输出目录应为新路径。

```sh
npm --prefix dist/tools040 ci --ignore-scripts --no-audit --no-fund
node scripts/dsh040/prepare-desktop-runtime.mjs --runtime dist/dsh040 --output dist/desktop040
node scripts/dsh030/desktop-smoke.mjs --dsh040 --runtime dist/desktop040 --upstream upstream --desktop-tools dist/tools040 --electron path/to/electron --output dist/check040
```

第二步只修改桌面副本，自动修正可选插件的配置与代码来源，并让[侧栏浏览器](https://github.com/ECNU/EduWork/issues/582)和后台智能体按同一工作区标识隔离存储。两项改动均核对修改前后的文件摘要并写入副本回执。旧命令中的 `--workspace-browser` 仍可使用。只有一项补丁的副本需要从原始 npm Runtime 重新生成。

第三步复用桌面测试程序，启动三个独立 Electron 进程。检查 Host 授权、工作台、草稿恢复、可选插件停用、同名手装覆盖及移除安装记录后残留链接的处理，最后重新打开 SQLite 检查写入。结果见输出目录下的 `report.json`、`shell/source-receipt.json` 和分阶段截图。测试使用合成插件及独立配置，不执行自动更新、迁移正式用户目录或生成发行包。

## 更新和退出

将 `EDUWORK_DSH040_UPSTREAM` 指向上述固定源码，将 `EDUWORK_DSH040_RUNTIME` 指向原始 npm Runtime，再执行以下命令。

```sh
node --test dsh-host/test/desktop-tasks040.test.mjs dsh-host/test/native-host-output.test.mjs dsh-electron/tests/update-channel-adaptation.test.mjs dsh-electron/tests/desktop-exit.test.mjs
```

测试使用实际编译的 Host 和 Cordis，注入模拟任务、定时提醒和长连接，检查更新确认后到达的任务、请求拦截、取消解锁及旧锁失效。另用 0.4 源码锁检查更新进度字段和取消下载。没有设置 0.4 环境变量时，原有更新通道测试继续使用默认版本的源码和锁。

## 画面传输

在 Windows 或 macOS 上，将 `EDUWORK_TEST_NATIVE_SHELL` 指向本轮编译的 `dist/check040/shell`，将 `EDUWORK_TEST_RUNTIME` 指向 `dist/desktop040`，再验证原生模块安装、通道连接与关闭、平台助手及错误处理。

```sh
node --experimental-test-module-mocks --experimental-transform-types --test dsh-electron/tests/frame-natives.test.mjs dsh-electron/tests/desktop-frames.test.mjs
```

真实窗口采集和 Office 预览仍需在目标平台单独验收。
