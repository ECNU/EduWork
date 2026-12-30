# 包维护与发布

**简体中文** | [English](PACKAGES_EN.md)

EduWork 在一个仓库维护公共插件，npm 包仍分别安装、版本管理和发布。Issue、PR、协议和开发文档统一在 `ECNU/EduWork`；机构专属实现留在 EduWork-ECNU。插件按各自的宿主要求复用；其中桌宠依赖 EduWork Electron 桌面桥接，其他 DSH 客户端需先集成同样的接口。

## 源码布局

| npm 包 | 源码与说明 | 开发安装根目录 |
| --- | --- | --- |
| `@eduwork/dsh-calendar` | [通用日历与日程](../dsh-plugins/calendar/README.md) | `dsh-plugins/calendar` |
| `@eduwork/dsh-calendar-subscriptions` | [日历订阅](../dsh-plugins/calendar-subscriptions/README.md) | `dsh-plugins/calendar-subscriptions` |
| `@eduwork/dsh-academic-calendar` | [教学日历与校历数据接口](../packages/dsh-academic-calendar/README.md) | `packages/dsh-academic-calendar` |
| `@eduwork/dsh-external-agents` | [外部智能体连接 / External agent connections](../packages/dsh-external-agents/README.md) | `packages/dsh-external-agents` |
| `@eduwork/dsh-decision` | [SystemOne 决策工具与技能](../packages/dsh-decision/README.md) | `packages/dsh-decision` |
| `@eduwork/dsh-auto-approval` | [命令自动审批](../packages/dsh-auto-approval/README.md) | `packages/dsh-auto-approval` |
| `@eduwork/dsh-annotation` | [选段引用与批注](../packages/dsh-annotation/README.md) | `packages/dsh-annotation` |
| `@eduwork/dsh-side-chat` | [侧边聊天与选区提问](../packages/dsh-side-chat/README.md) | `packages/dsh-side-chat` |
| `@eduwork/dsh-message-edit` | [编辑消息](../packages/dsh-message-edit/README.md) | `packages/dsh-message-edit` |
| `@eduwork/dsh-desktop-pet` | [桌面宠物与宿主要求](../packages/dsh-desktop-pet/README.md) | `packages/dsh-desktop-pet` |
| `@eduwork/dsh-literature` | [文献检索、引用与全文](../packages/dsh-literature/README.md) | `packages/dsh-literature` |
| `@eduwork/dsh-oidc` | [身份、凭据与模型接入](../packages/dsh-oidc/README.md) | `packages/dsh-oidc` |
| `@eduwork/dsh-memory` | [本地记忆与历史检索](../packages/dsh-memory/README.md) | `packages/dsh-memory` |
| `@eduwork/dsh-mail` | [邮件助手](../packages/dsh-mail/README.md) | `packages/dsh-mail` |
| `@eduwork/dsh-knowledge-studio` | [Studio](../packages/dsh-knowledge-studio/README.md) | `packages/dsh-knowledge-studio` |
| `@eduwork/dsh-verymath` | [数学科研：论文阅读、术语库、写作与计算](../packages/dsh-verymath/README.md) | `packages/dsh-verymath` |
| `@eduwork/dsh-diagram` | [画图：可编辑的 draw.io 图](../packages/dsh-diagram/README.md) | `packages/dsh-diagram` |
| `@eduwork/dsh-artifact-services` | [Office、语音、图像与媒体服务](../packages/dsh-knowledge-studio/packages/artifact-services/README.md) | 与 Studio 共用已有 workspace |
| `@eduwork/dsh-remote-access` | [远程访问与自托管中继](../packages/dsh-remote-access/README.md) | `packages/dsh-remote-access` |
| `@eduwork/dsh-webapp-pool` | [本地 Web 应用池](../packages/dsh-webapp-pool/README.md) | `packages/dsh-webapp-pool` |

各开发安装根分别保留自己的 `package-lock.json`，不把所有依赖提升到仓库根。Studio 保留已有 `packages/artifact-services` 子 workspace，两个包仍分别生成 tarball。其他包之间使用 npm 公开导出，不跨目录导入彼此的实现文件。

侧聊可单独从消息按钮开启；同时启用批注 `>=0.1.1 <0.2.0` 时，通过可选的 `annotationSelection` 服务接入同一个选区操作栏。两个插件分别安装和启停。侧聊检查与发布工作流使用锁定的 DSH `0.3.0-rc.5` Runtime 运行真实会话、归档和报错提示测试；模型输入使用合成数据。

## 兼容声明与构建锁

决策插件使用 DSH 原生 bundle、工具和技能，从已发布的 npm 原包预装。决策服务默认关闭；支持显式 API Key、可选 OIDC 和免鉴权服务配置，配置完成后启用。包检查使用锁定的 DSH `0.3.0-rc.5` Runtime（`EDUWORK_DECISION_RUNTIME`），测试不请求真实模型。

命令自动审批插件通过决策插件的公开 `./core` 导出请求决策服务，以默认关闭的可选插件预装；启用还需要在权限插件配置中加入对应预设。包检查使用锁定的 DSH `0.3.0-rc.5` Runtime（`EDUWORK_AUTO_APPROVAL_RUNTIME`）跑真实审批流程，测试不请求真实模型。

画图插件在 civilization-os/dsh-drawio 0.4.6（Apache-2.0）的基础上修改，改动记在包内 `NOTICE`。它随包分发 draw.io 网页文件：`npm run build` 按 `drawio.lock.json` 下载 draw.war，核对 SHA-256 后取出画板和渲染所需的文件，叠上 `drawio/` 里的入口页和离线配置，放进 `vendor/drawio`（不进 Git）；npm 包里带着这些文件，运行时不下载。包检查使用锁定的 `0.3.0-rc.5` Runtime（`EDUWORK_TEST_RUNTIME`），在真实 Chromium 里渲染（CI 的 Linux 和 Windows 上用已安装的 Chrome 或 Edge），测试不请求真实模型。桌面装配以产品锁为准。

桌面装配为 `auto-approval` 预设复用 DSH 的自动审查图标，菜单和当前模式入口保持一致。这是带输入哈希校验的显示适配，不改预设 ID、沙箱、审批规则或默认选择，也不修改发布的 npm 原包。

编辑消息插件用 DSH 原生分叉重发改过的消息，桌面首次装配默认启用，用户可在插件页关闭。构建和包检查使用锁定的 DSH `0.3.0-rc.5` Runtime（`EDUWORK_MESSAGE_EDIT_RUNTIME`），测试不请求真实模型；浏览器验收脚本在本地运行，不进普通 CI。

`peerDependencies` 表示插件支持的宿主 API 范围；开发依赖、`package-lock.json` 和产品组件锁记录一次构建的确切输入，两者分别维护。对已验证兼容的同一 API 系列，peer 应使用有上下界的版本范围，避免逐个追加 rc 版本。范围需要检查预发布版本的匹配语义，并在支持范围内验证实际插件加载与工具调用；不能仅因版本号相邻就假定兼容，也不使用 `*` 跳过边界。

内核升级时，若已发布插件的兼容范围覆盖目标版本，且 API 与行为验证通过，直接复用 npm 原包。只有需要修改已发布的声明或实现时，才为对应插件发布新版本。

以 0.3.0 系列为例，多数插件在 DSH 的 `peerDependencies` 和适用的 `engines.dsh` 中声明 `>=0.3.0-rc.2 <0.3.1-0`，覆盖后续 0.3.0 候选版和 0.3.0 正式版，排除 0.3.1 的预发布版及更高版本。各插件按实际支持情况保留下界。升级时用 `scripts/dsh030/check.test.mjs` 核对声明和版本边界，再用目标 Runtime 和 npm 原包装配、加载插件，确认通过后更新桌面锁。

桌面专属扩展仍在装配时构建，其适配结果只代表该次产品构建。已独立发布的插件直接使用 npm 产物，不重建客户端、改写 peer 声明或修改 bundle；包自身的兼容范围在其发布流程中维护。

## 本地开发

插件检查和发包前的构建使用 Node.js 24.22.3。侧聊、消息编辑、决策、自动审批、日历、日历订阅、校历和画图使用独立的 [DSH 0.3.0-rc.5 锁](../third_party/dsh/candidate-v0.3.0-rc.5/LOCK.json)。在仓库根目录运行以下命令即可复现 CI。检查时会在临时目录安装官方 Runtime，核对回执和插件兼容性，结束后清理。此步骤不改变桌面发行锁。

```sh
node scripts/packages/manage.mjs install dsh-message-edit
node scripts/packages/manage.mjs check dsh-message-edit --prepare-runtime
```

已按[联调指南](DSH-0.3.md)准备好 Runtime 的开发者也可按包说明设置环境变量，省略 `--prepare-runtime`。其他插件保留各自的检查步骤。以下以 OIDC 为例。

```sh
node scripts/packages/manage.mjs list
node scripts/packages/manage.mjs install dsh-oidc
node scripts/packages/manage.mjs check dsh-oidc
node scripts/packages/manage.mjs pack dsh-oidc
```

也可以进入包的开发根，使用原有 `npm ci`、`npm run build`、`npm test` 和专项验收命令。`pack` 使用已经构建的文件，不隐式重建；先运行 `check`。输出在 `dist/npm-packages/<包标识>/`，含 tarball、文件清单、版本、源码提交、脏目录标记和校验和。共享服务使用 `dsh-artifact-services` 作为选择标识，其检查同时覆盖 Studio。

Studio/共享服务的 Node 测试也会生成真实 Office 文件。先准备 Python 3.12+ 的独立环境，执行 `python -m pip install -r packages/dsh-knowledge-studio/packages/artifact-services/python/requirements.txt`，并将 `DSH_OFFICE_PYTHON` 环境变量设为该 Python 解释器的绝对路径。CI 会自动完成这一步；无需安装浏览器或登录任何企业服务。

自动检查只运行受影响的开发根，在 Linux 上运行；`dsh-auto-approval` 和 `dsh-webapp-pool` 要处理宿主机的路径，同时在 Windows 上检查。共享服务变更会连带检查 Studio；仅修改包根目录的 README 或 AGENTS.md 时，只检查入口与链接；包内 Skill、协议文档和图片仍执行该包的检查与打包。UI、真实服务登录、邮件、Office 与音视频全流程，按实际行为改动在本地做专项验收。普通 CI 不下载浏览器、不调用真实模型、不发布 npm 或桌面 Release。

## 审批提示的多语言

插件通过 `tools/pre-execute` 请求审批时，保留原有 `reason` 作为稳定原因，同时提供 `displayReason: { zh: '中文提示', en: 'English prompt' }`。DSH 官方审批面板使用当前界面语言解析展示文案；不要在 Host 按系统语言预先选定一个字符串，也不要自行替换审批面板。缺少 `displayReason` 的旧请求仍显示 `reason`。

这里只翻译插件提供的固定提示。工具名、路径、收件人及用户或模型提供的内容保持原样；权限模式、拒绝条件、审批触发时机及“允许一次”的含义不随语言变化。新增审批点应验证中英文、语言切换及原有权限分支，可参考 `scripts/test/plugin-locale.test.mjs` 的官方面板回归测试。

## 独立 npm 包发布

各包使用自己的 SemVer，保持现有包名、公开导出、配置标识和数据路径。每次发布使用新版本，不覆盖已经发布的版本。若共享服务版本变化，同步 Studio 的精确依赖与开发锁；先发布并核验共享服务，再发布 Studio。

唯一发布工作流为 `.github/workflows/packages-release.yml`（Actions 中的 **Package npm module**）。按包选择，默认 `publish=false`，只做构建、测试和打包。插件仅发布到 npm，不创建插件 GitHub Release 或 Git tag；GitHub 发布入口保留给桌面客户端版本。

真正发布时：

1. 确认该包的新版本、变更记录及相关本地验收；提交源码和 lock。
2. 将已审查的变更合入并推送到 `main`，记录准备发布的完整 40 位提交 SHA。
3. 在 **Run workflow** 的来源选择 `main`，将该 SHA 填入 `source_commit`，再选择包和 `publish=true`。工作流锁定触发时的提交；如果它与填写的 SHA 不一致，发布会停止，需要重新核对源码。稳定版本使用 `latest`，预发布版本使用 `dev`；产品版本号不参与 npm 版本判断。
4. 工作流构建并检查选定包，只发布同一工作流生成、校验通过的 tarball；发布 job 不重建、不执行包生命周期脚本。核验 npm 中的包版本、integrity 和 provenance 后，再更新客户端的精确依赖锁。

发布需要在 **每个 npm 包** 的 Trusted publishing 中设置 GitHub Actions：组织 `ECNU`、仓库 `EduWork`、workflow `packages-release.yml`、environment `npm`。绑定和包内仓库地址必须与 GitHub 返回的 `ECNU/EduWork` 大小写一致，npm 来源证明校验区分大小写。GitHub 对应 environment 也叫 `npm`。此处带 provenance 的发布路径要求公开仓库和有效的绑定；仅检查打包时使用 `publish=false`。详见 [npm 官方 Trusted publishing 说明](https://docs.npmjs.com/trusted-publishers/)。

维护者可用 `npm trust list @eduwork/dsh-oidc --json` 检查绑定，其他包替换包名即可。调整仓库、工作流或 environment 时，先核对现有绑定，再创建新绑定并删除对应的旧绑定，不删除其他有效发布入口。npm 可能要求在系统浏览器完成账户验证。

不要保存长期 npm Token。若必须在完成 CI 发布验证前发布，由维护者在明确授权后用自己的 npm CLI 与交互验证发布已检查的 tarball；不能声称拥有 GitHub provenance。

## 客户端装配

当前桌面从 npm 安装[产品清单](../third_party/dsh/candidate-v0.3.0-rc.5/source-probe/package.json)中锁定的插件。插件源码仍独立维护，其他兼容 DSH 客户端也可从 npm 单独安装。`third_party/dsh/candidate-v0.3.0-rc.5/` 下各包的组件 JSON 记录版本、来源提交、tarball SHA-256 和 npm integrity，`source-probe/package.json` 与 `package-lock.json` 固定实际安装。这里保留的 `source-probe` 目录名是构建入口名称，不表示从插件源码安装。Web 应用池当前只登记为源码包，尚未加入这一产品清单；发布并核验 npm 包后，再按本节顺序更新组件锁。

消息编辑以 `@eduwork/dsh-message-edit` 预装，首次装配默认启用，用户可通过原生插件管理器关闭；已保存的关闭偏好在升级和重启后保留。

自动审批以 `@eduwork/dsh-auto-approval` 预装，默认关闭。启用插件后仍需配置决策服务并选择相应权限模式；装配不会改变已有会话的权限选择。桌面配置允许已装配的 `auto-approval` 插件参数及基础权限插件的 `permission` 预设；发行版可以提供配置，用户已有配置保持优先。

VeryMath 以 `@eduwork/dsh-verymath` 预装，默认关闭。首次启用会注册随包的 30 项官方工作流程，用户可在 VeryMath 面板逐项取消并保存选择；关闭插件会卸载其技能和工具。完整官方目录与配套资源保留在 npm 包中，不复制到常驻技能目录，也不自动安装数学工具链。桌面配置接受已装配的 `verymath` 参数，沿用原包的技能选择行为。

批注、侧聊、远程访问和决策使用 DSH 原生 bundle，首次预装时注册一次，此后由原生插件管理器保存启停选择。`assembly.json` 的 `optionalBundles` 标明这类可选预装包，Profile 记录已处理的包名；已手动安装的包复用原有激活记录，不重复注册，已停用的包不会因重启再次启用。产品开始自带某个 bundle 之前，用户可能已从插件管理装过它；DSH 会优先加载 Profile 里的这份，自带版本就用不上。所以启动时，从 npm 装的、版本不高于自带版本的这类安装会从 Profile 移除（依赖条目、包链接和锁文件条目），保留原来的启停状态，不联网；版本更高或无法比较的，以及从本地路径、Git、压缩包或别名装的，都保留。来源以 pnpm 锁文件里实际解析的为准，用 `dsh plugin link` 换成本地开发包的也保留。如果手装插件文件缺失，只按锁文件中的已解析版本或依赖中指定的确切版本比较。只有版本范围、无法确认具体版本时，保留原记录。移除中途失败时启动照常进行：链接没删掉的照常加载原安装；链接已删、锁文件没写成的加载自带版本，依赖条目和锁文件条目留到下次启动再清理。原有核心 bundle 的规则保持不变。远程访问的设置入口注册后，中继连接仍默认关闭，须由用户配置中继地址、接入方式并主动开启；不会自动连接公共服务器。服务端部署见[远控指南](../packages/dsh-remote-access/docs/DEPLOYMENT.md)。

装配先验证组件锁与 npm 安装一致，再构建产品自身的桌面扩展。媒体模板、PDF runtime、插件客户端和随包 skills 均使用发布包里的文件；不再从 `packages/` 覆盖。`assembly.json` 区分 `externalPackages` 与 `sourcePackages`，并保存发布包文件摘要，在产品装配和机构扩展后检查是否被改写。锁不一致、缺包或存在 workspace 链接时立即失败，不回退到源码。

`source-probe` 中与 DSH Runtime 共用的顶层依赖必须锁为相同版本和 integrity；需要不同版本的传递依赖由 npm 放在对应包的子目录。升级锁后检查这项约束，避免合并目录时悄悄改变插件的依赖。完整插件安装锁保留在产品 `d/.eduwork-plugin-install-lock.json`，摘要写入装配回执。

插件变更顺序为：源码测试 → 发布 npm → 核验 registry 原包 → 更新产品组件锁和 npm 锁 → 整包验收。兼容范围与产品精确锁分别维护；正式装配不使用 `latest`。本地插件开发仍使用各包自己的开发根，不将未发布源码混入客户端。机构版复用公版的 npm 依赖，可增加自身扩展、配置与 skills，但不能覆盖已锁定的公共包。

`@eduwork/dsh-desktop-pet` 从 npm 安装已发布版本。其版本、来源提交、integrity 和 tarball SHA-256 位于 `third_party/dsh/candidate-v0.3.0-rc.5/desktop-pet.json`，并由同目录下的 `source-probe/package-lock.json` 固定安装。产品保留桌面壳的悬浮窗口能力，不再从桌宠源码目录覆盖包或重建它的设置页；插件更新须先发布 npm、验证产物，再更新产品锁。


`@eduwork/dsh-literature` 是独立插件，fork 自 `SihanLv/dsh-literature`，由 EduWork 接续维护。当前桌面从 npm 安装组件锁指定的已发布版本，版本、integrity、tarball SHA-256 和来源提交记录在 `third_party/dsh/candidate-v0.3.0-rc.5/literature.json`，不从源码覆盖该包。历史构建保留原 `@shlv/dsh-literature` 锁。

历史 DSH 0.1.5 配方的 `config/assembly.eduwork.json` 保留 `third_party/npm-015-rc1/*/LOCK.json`，不用于当前默认桌面构建。编辑 `packages/` 不会自动混入 GitHub 桌面包；遵循[构建指南](BUILD.md)中的“发布插件 → 核验 registry → 更新锁 → 构建产品”顺序。开发根里的 workspace 链接不能作为正式客户端的发布凭据。

组件锁保存对应 npm 包的版本、来源提交和内容校验值。更新包时，核验 registry 中的实际产物，再同步锁文件；不要将开发目录的 workspace 链接作为发行输入。

## 源码许可与已发布包

项目主许可证为木兰 PSL v2。迁移模块的源码 manifest 使用 `MulanPSL-2.0 AND MIT` 表示新贡献与历史 MIT 代码的分别适用范围；文献插件继续使用 MIT。发布时一并携带 `LICENSE`、`LICENSE-MIT`、`LICENSING.md`，第三方声明与素材许可保持独立。

许可证迁移不覆盖旧 npm 版本，不修改产品锁中已发布依赖的许可或哈希；当前源码版本号不是重发旧包的授权。下一次 npm 发布必须使用新版本、校验实际 tarball 的许可文件后再更新产品锁。
