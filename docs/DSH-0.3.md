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

## 提交前

- 写明实际运行的版本、插件路径和验证结果，区分清单通过、实际加载和用户操作验证。界面变化附前后对比。
- 如果上游已有相近能力，比较相同输入下的行为、权限及数据保留情况。可以先提对照结果，再讨论是否移除旧实现。
- 主题 PR 保持单一目的。产品装配锁、npm 发布和正式升级验收由维护者协调。
