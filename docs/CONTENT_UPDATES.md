# 配置与 Skills 独立更新

[English](CONTENT_UPDATES_EN.md) · [软件更新](UPDATES.md) · [机构装配](BUILD.md)

Electron 客户端可以从发行方配置的 HTTPS 源下载小型内容包，用于更新机构模型目录、功能开关、媒体配置、远程访问中继和官方 Skills。修改这些内容不再需要下载整个客户端。公版默认不启用远程内容管理，管理员须显式配置来源、公钥及允许更新的组件。

## 用户在哪里更新

在「设置 → 关于」点「检查更新」，同时检查软件和内容。展开「配置与技能更新」可查看各组件修订号、内容下载进度和生效状态。没有配置内容源时，不显示该区域。

左下角仍为一个蓝色小按钮，点击打开同一更新面板。内容可以单独下载；同时发现软件和兼容的内容更新时，“下载更新”也会开始下载内容。下载后可继续工作，内容在下次启动时生效，也可点击“重启使内容生效”。请先完成正在运行的任务。

内容与软件共用公测／开发渠道选择。切换渠道不会回退已安装内容。内容不兼容时提示先更新软件，不尝试安装插件或运行时来满足依赖。

## 更新边界

| 内容 | 独立更新范围 |
| --- | --- |
| 配置 | `organizations`、`features`、`media`、`remoteAccess` 四个区域；签名默认值与本地文件按字段合并，保留用户修改 |
| Skills | 完整的发行方 Skills 目录快照，包括指引、参考资料和依赖现有运行时的辅助脚本 |
| 程序、插件、npm 包、Python／Node／浏览器 | 继续通过软件整包更新；内容包禁止携带可执行二进制及运行时目录 |
| 用户内容 | 个人／工作区 Skills、用户模型、登录凭据、会话、桌面偏好均不覆盖 |

内容在启动时写入唯一生效的 `config/eduwork.jsonc`，不再在内存中覆盖文件内容；自动改写前保留唯一一份 `data/configuration/eduwork.previous.jsonc`。手工修改优先保留，冲突在更新面板显示。Logo 等相对路径仍从配置目录解析。详见[配置文件](CONFIGURATION.md)。配置不得修改更新源、公钥、桌面偏好或产品身份。机构发行可以管理配置；普通公版用户可只授权 Skills 更新。直接修改过随包 Skills 的安装会停止应用在线 Skills，并提示将修改保存为个人 Skill。

每个源提供所管组件的完整快照。用户即使错过多次更新，也可直接获取最新内容。配置与 Skills 分别维护组件修订号。需要两个组件同时生效时，使用单源，在同一包中提升两者的修订号。

## 随配置发布校历

在发行计划的 `configuration.academicCalendars` 列出相对于计划的学年 JSON 路径，例如 `["calendar/2026-2027.json", "calendar/2027-2028.json"]`。这是完整快照，首项是没有保存选择时的默认学年。每项遵循教育插件的 schemaVersion 2，并带正整数 `revision`。更正同一学年的数据须增加该学年修订号，修改清单须同时增加配置组件和整份发行计划的修订号。签名清单沿用现有大小上限；只携带供客户端选择的学年。

已启用配置更新的桌面端在下次启动时，从验签快照重建 UTF-8 JSON 数组文件，通过 `EDUWORK_ACADEMIC_CALENDARS_FILE` 将路径提供给校历插件。尚无校历配置时，插件使用随包的离线数据。旧客户端仍可读取同一发行的常规配置。

## 发行配置

在基础 `config/eduwork.jsonc` 中增加下列对象。公钥替换为发行方自己的 Ed25519 SPKI PEM 公钥；示例占位符不能直接用于部署。

```json
"contentUpdates": {
  "publisher": "example",
  "baseURL": "https://downloads.example.org/eduwork/content",
  "publicKey": "-----BEGIN PUBLIC KEY-----\n<Ed25519 公钥>\n-----END PUBLIC KEY-----\n",
  "configuration": true,
  "skills": true,
  "bundled": { "configuration": 1, "skills": 0 }
}
```

`configuration` 与 `skills` 省略时均为 `false`。`bundled` 表示当前软件包内置内容的修订号，省略或 `0` 表示未编订修订号。以后整包更新携带了新内容，必须同步提高相应的内置修订号，防止旧缓存盖过新配置。版本已经发布后，不得原地改变内容或复用修订号。

要分别发布配置和 Skills，在上例的 `contentUpdates` 中增加 `"skillsBaseURL": "https://downloads.example.org/eduwork/skills"`。`baseURL` 只接收配置，`skillsBaseURL` 只接收 Skills。两个地址均须为 HTTPS，不能含凭据、查询参数或片段。同域同端口下目录不能相同或互相包含。省略 `skillsBaseURL` 时沿用单源。

双源共用 `publisher`、`publicKey` 和渠道，各自验签、缓存并防止修订号回退。一次检查或下载处理所有已启用的源，界面分行显示状态。关闭某个源会停止请求并保留修订记录。一边下载失败不影响另一边更新，两者可以在不同时间生效。

私钥保存在发行机器的私有目录中，不进入 Git、CI 原包、客户端或上传目录。客户端仅携带公钥。更换更新源或公钥须通过基础配置／软件发行完成，远程内容不能更换自己的信任依据。机构发行可以[首次启动下载签名配置](PUBLISHER_BOOTSTRAP.md)，直接分发 CI 原包；静态配置部署仍可由管理员本地装配。

可用 OpenSSL 生成密钥：`openssl genpkey -algorithm ED25519 -out content-signing.pem`，再执行 `openssl pkey -in content-signing.pem -pubout -out content-public.pem` 导出公钥。操作目录应在仓库外，私钥仅授权发行账户读取。

## Skills 依赖与发行计划

软件采用 SemVer，内容使用正整数 `revision`。**同一个源**的公测和开发渠道共用递增的发行修订号。修改组件时还须增加该组件修订号，未变组件保留原字节和修订号。新增独立 Skills 源可以从 1 开始，原配置源继续沿用已有序号。

每个 Skill 在发行计划的 `entries` 中声明依赖，必须存在同名目录下的 `SKILL.md`。`requires.minClient` 与 `requires.capabilities` 必填；`maxClientExclusive` 可限制最高客户端版本。整个包的依赖必须覆盖全部 Skills；每个 Skill 的客户端上限若填写，应与包的上限一致。

内容兼容性按所用配置字段、工具接口及客户端版本范围声明。普通配置默认省略 `requires.dsh`，只列实际依赖的能力，不能将安装包的完整插件清单复制为前置条件。`dsh` 仍可选，用于确实依赖某个内核实现的内容；一旦填写，客户端按精确版本检查，包括离线缓存。上游仅变更 rc 版本号不构成重签配置或限制旧客户端的理由。

含 `remoteAccess` 的配置还应声明 `package:@eduwork/dsh-remote-access` 能力，并把 `minClient` 设为首个支持 `remoteAccess` 的客户端版本：更早的客户端不认识这个区域，会拒绝整个配置包，有了这两项则只提示先更新软件。

只修正兼容声明时，提高清单的发行修订号并重新签名；配置或 Skills 正文未变，保留其字节与组件修订号。签名、哈希、防倒退和必要能力检查仍执行。软件构建的内核、npm 产物和来源锁继续精确固定，不能用放宽构建锁代替正确的兼容声明。

含平台相关脚本时，使用 `platforms` 限定 `win32`、`darwin` 或 `linux`；省略代表全平台，发布方需自行验证。平台兼容检查不能代替对应操作系统的安装与运行验收。

能力名称来自安装包 `resources/product/assembly.json`：`package:<包名>` 对应 `managedPackages`，`plugin:<包名>` 对应 `localPlugins`。它表示该能力已随程序安装，不能代替模型、账户等服务的可用性检查。不能借此声明或下载新的插件依赖；程序版本范围应覆盖所需的工具接口版本。

将以下内容保存为发行机器上的 `plan.json`，文件路径相对此计划文件解析。配置补丁为普通 JSON，只包含上表允许的区域。Skills 路径是完整官方 Skills 根目录，个人 Skills 不得放入其中。

```json
{
  "channel": "development",
  "revision": 2,
  "requires": {
    "minClient": "0.3.6-dev.20260916.1",
    "capabilities": ["package:@eduwork/dsh-oidc"]
  },
  "configuration": { "revision": 2, "path": "configuration.json" },
  "skills": {
    "revision": 1,
    "path": "official-skills",
    "entries": [{
      "name": "example",
      "requires": {
        "minClient": "0.3.6-dev.20260916.1",
        "capabilities": []
      }
    }]
  }
}
```

上例适用于同时管理两类组件的单源。单源只管理一类时，仅保留该组件。配置补丁示例为 `{"features":{"visionFallback":true}}`。辅助脚本使用现有运行时，不执行安装钩子、npm 或 pip。

**双源须分开签发。** 每份计划保留 `channel`、`revision`、`requires`，只含 `configuration` 或 `skills` 之一。按各自的内容填写依赖和修订号。脚本按组件自动选取地址，会拒绝联合计划。只更新配置时，执行一次配置计划即可，无需重新签发 Skills。

## 生成与发布

使用 Node 24，在源码根目录执行：

```powershell
node scripts/create-content-update.mjs --config /private/eduwork.jsonc --plan /private/plan.json --key /private/content-signing.pem --output /private/new-content-output
```

每份计划使用单独且不存在的输出目录。脚本校验密钥、配置、路径和依赖，只生成本地文件。上例的输出如下。

```text
new-content-output/
  bundles/content-2-<sha256>.json
  development/latest.json
  content-2-offline.json
  receipt.json
```

先在隔离客户端验证下载、重启生效和失败回退，再上传不可变的 `bundles/` 文件，最后更新渠道的 `latest.json`。发布公测内容时，在 `stable` 与 `development` 分别签署对应渠道的清单，指向相同内容包，使开发渠道也收到公测内容。所有渠道的修订号须保持单调。

清单地址为 `<源地址>/<stable|development>/latest.json`。内容包必须位于对应的 HTTPS 源目录内，不接受重定向、登录 Cookie、查询凭据或临时下载令牌。服务端可配置 `latest.json` 为不缓存，哈希命名的内容包长期缓存。删除 `latest.json` 只停止新下载，不撤回已经应用的内容。

清单为 `schemaVersion: 1` 的签名信封，包含原始 JSON 字节的 base64url `payload` 与 Ed25519 `signature`。载荷绑定发布者、渠道、发行修订、依赖、组件修订及包的 URL／字节数／SHA-256。内容包为 JSON，每个 Skill 文件还记录相对路径、大小、SHA-256 及 base64 内容；总包上限 16 MiB。客户端先验签，再验包；包内禁止路径穿越、重复文件、符号链接、未声明的 Skill 入口和可执行二进制。

## 启动、回退与诊断

下载内容暂存在 `data/content-updates/`，不改动程序。下载失败可以重新检查后重试；内容包较小，重试重新下载。文件应用阶段与桌面试运行分别记录，仅在桌面完成加载后提交新的生效状态。启动失败或试运行被中断，配置恢复唯一备份、Skills 恢复上一生效修订；更新期间的手工配置修改保留。

权限、文件占用或磁盘空间等本地读写问题，以及在进入桌面试运行前中断的文件事务，不再把内容修订标记为坏版本。修正本机问题后可重试同一签名内容。真正启动失败的内容仍停止自动重试，发行方修改内容时须发布更高修订号。用户主动“检查更新”、在首次启动窗口“重试下载”或导入签名离线包，可重新验证并试用最高已接收修订中的同一失败内容包，也适用于旧版留下的失败记录；后台检查不授权这种重试。所有签名、渠道、依赖、组件版本及防倒退检查仍生效，不接受更低修订或同号不同包。

新软件包的内置修订号及客户端／DSH 兼容限制会参与启动选择。已有可用配置时，内容源离线不影响正常启动。机构首次获取配置的要求见[启动与回退](PUBLISHER_BOOTSTRAP.md#启动与回退)。诊断 ZIP 记录软件与内容各自的状态、修订号和错误信息，不包含私钥、登录凭据或完整内容包。

首次支持此机制仍须先升级软件；旧 Go 过渡版继续使用既有整包升级路线。
