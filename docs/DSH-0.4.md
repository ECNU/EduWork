# DSH 0.4 插件联调

[适配专题](https://github.com/ECNU/EduWork/issues/574)使用 `integration/dsh-0.4` 集成分支。请从该分支创建主题分支，提交 PR 时选择它作为目标。本页用于独立 Web 验证。公版桌面仍使用 [0.3 构建流程](DSH-0.3.md)。

## 准备 Runtime

在仓库根目录使用 Node.js 24.22.3 和随附的 npm。以下命令从[开发锁](../third_party/dsh/candidate-v0.4.0-rc.2/LOCK.json)安装 [0.4.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.2)。第一次运行需要访问 npm，输出目录必须是新目录。

```sh
node dsh-desktop/scripts/prepare-dsh-runtime.mjs --source npm --lock third_party/dsh/candidate-v0.4.0-rc.2/LOCK.json --output dist/dsh040
node scripts/dsh040/check.mjs --runtime dist/dsh040
node scripts/dsh040/web-smoke.mjs --runtime dist/dsh040
```

开发锁保留 Memory 使用的 SQLite 后端，固定 pi-ai 1.11.0，并将六项共享依赖与现有插件安装锁对齐。这里安装的是 npm 原包，不会自动应用上游 pnpm 源码工作区的补丁。模型请求和历史会话仍需单独验证。

## 检查插件源码

以 Decision 为例，先构建，再用指定 Runtime 检查插件声明和启动状态。

```sh
npm --prefix packages/dsh-decision run build
node scripts/dsh040/check.mjs --runtime dist/dsh040 --plugin packages/dsh-decision
node scripts/dsh040/web-smoke.mjs --runtime dist/dsh040 --plugin packages/dsh-decision
```

`check.mjs` 先读取官方准入结果，再检查全部 peer 依赖。即使插件未声明 `engines.dsh`，或官方只检查该字段，也会核对 Cordis、Schemastery 等依赖。React 和 React DOM 按渲染器声明的版本下限检查，不能据此确认前端实装版本。桌面专属依赖在 Web 中可能缺失。

`web-smoke.mjs` 会执行插件代码，只传入可信且已构建的 Web bundle。脚本使用临时主目录，在回环地址启动官方 Web，检查前端响应、插件来源和 Loader 活跃状态，退出后清理临时配置。CI 在 Ubuntu、Windows 上运行[同一套冒烟检查](../.github/workflows/validate-dsh040.yml)。插件入口活跃只代表已加载，业务操作和桌面窗口需要另测。

## 联调日历三包和桌宠

将 `EDUWORK_DSH040_RUNTIME` 和 `EDUWORK_TEST_RUNTIME` 都设置为已准备好的 `dist/dsh040` 的绝对路径，然后运行以下命令。

```sh
node --test scripts/dsh040/check.test.mjs scripts/dsh040/calendar.test.mjs packages/dsh-desktop-pet/test/host.test.mjs
```

日历测试把当前源码的三个包放入同一个临时 Web 配置，只启用校历 bundle。三次启动分别核对六个入口的加载来源、停用状态和重新启用后的日程读回。测试通过官方工具接口读取日程、订阅和课表，并检查缺少智能体会话时能否拒绝写入。此处不渲染日历面板。

桌宠测试加载实际 Runtime 的 Host 插件，用测试桥接记录桌面配置与关闭请求。窗口显示、交互和随桌面启动需另行验证。

## 对照已发布的插件

将[公版插件清单](../third_party/dsh/candidate-v0.3.0-rc.5/source-probe/package.json)及其同目录下的 `package-lock.json` 原样复制到一个新目录，例如 `dist/plugins-baseline`。不要复制已有的 `node_modules`。与产品装配一样，peer 由 Runtime 供应。

```sh
npm --prefix dist/plugins-baseline ci --legacy-peer-deps --ignore-scripts --no-audit --no-fund
node scripts/dsh040/audit-published.mjs --runtime dist/dsh040 --plugins dist/plugins-baseline
```

报告按包记录已发布版本、来源提交、文件摘要、依赖和客户端注入项。检查会显式请求全部 bundle，包括默认关闭项，并独立核对各入口的加载前预检。官方跳过的 bundle 及被禁用的入口会列在结果中。命令成功表示已完成核对，不能据此认定插件兼容或已执行。源码改动不会写入发布包，也不会自动进入桌面。
