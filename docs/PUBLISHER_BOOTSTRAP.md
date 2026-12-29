# 首次启动获取机构配置

[English](PUBLISHER_BOOTSTRAP_EN.md) · [配置文件](CONFIGURATION.md) · [内容更新](CONTENT_UPDATES.md) · [构建指南](BUILD.md)

机构发行可以直接分发 GitHub CI 生成的 Electron 原包。包内只携带发行身份、更新渠道和验签公钥，客户端在首次启动时下载机构配置。Windows 与 macOS 复用同一套实现，无需为了加入机构配置再修改 ZIP 或制作配置 PKG。

公版默认仍读取用户配置，不联系任何学校的配置服务。此功能由机构发行明确启用，不改变使用公版加本地配置的部署方式。

## 启用方式

发行资源中提供 `desktop/configuration-policy.json`，设置 `ownership: "publisher"`；再通过发行的 `resources` 将 `desktop/publisher-bootstrap.json` 放入产品目录。后者包含更新渠道与验签信息：

```json
{
  "schemaVersion": 1,
  "updates": {
    "provider": "static",
    "manifestURL": "https://downloads.example.org/app/development/latest-windows-amd64.json"
  },
  "contentUpdates": {
    "publisher": "example",
    "baseURL": "https://downloads.example.org/content",
    "publicKey": "-----BEGIN PUBLIC KEY-----\n<Ed25519 SPKI 公钥>\n-----END PUBLIC KEY-----\n",
    "configuration": true,
    "skills": true,
    "bundled": { "configuration": 0, "skills": 0 }
  }
}
```

示例公钥必须替换后才能构建可用发行。`updates` 是软件更新源，遵循[现有协议](UPDATES.md)；`contentUpdates` 是签名配置与 Skills 更新源。软件更新地址中的渠道只是源定位信息，不能代替用户的渠道偏好。默认渠道由桌面打包的 `UpdateDefaultPolicy` 控制；macOS 未显式指定时，开发版本为 `development`，其他版本为 `stable`。引导文件不允许写 `defaultPolicy`；用户已保存的选择始终优先。

`configuration` 必须开启，内置配置修订号必须为 `0`。Skills 可随软件提供（`skills: false`），也可与配置一起签发或另设独立源。发布前，每个已启用的源都须为各支持渠道备好兼容的完整快照。

随包 `desktop/eduwork.jsonc` 只保留公开产品名称、空机构目录与安全默认值。Client ID、模型目录和媒体服务参数放入签名内容包；密码、Client Secret、个人 Key、登录令牌、签名私钥不能放入任何客户端配置包。下载只是分发方式，不会让客户端最终获得的参数变成保密信息。

## 启用独立 Skills 源

在上例的 `contentUpdates` 中添加 `"skillsBaseURL": "https://downloads.example.org/skills"`，将 `configuration` 和 `skills` 都设为 `true`。[两个源分开签发](CONTENT_UPDATES.md)，原配置地址可继续供旧版使用。

旧安装尚无 `skillsBaseURL`，且发行者、公钥和配置地址匹配时，升级会按发行默认值开启两项更新，无论原开关如何。匹配地址包括当前 `baseURL` 和 `migrateFrom` 声明的旧地址。自定义源、显式指定的测试配置和已接入双源的设置保持不变。

首次接入双源时，即使原配置地址没变、本地配置已生效，客户端也会尝试下载 Skills。暂时无法下载时可使用内置技能启动，稍后在「设置 → 关于」检查更新。

支持回滚的 Windows 更新先在内存中接入双源，下次普通启动才将 `skillsBaseURL` 写入配置，确保回滚时旧版仍能读取文件。

## 启动与回退

发行方可以另提供完整的 `desktop/publisher-bootstrap.win32.json`、`desktop/publisher-bootstrap.darwin.json` 或 `desktop/publisher-bootstrap.linux.json`。客户端优先使用当前平台的文件；只有该文件不存在时才回退到通用文件，格式错误不会改用其他平台的来源。各平台可以分别管理配置、Skills、修订号和兼容性要求，通用文件仍兼容已有发行。初始化后，实际来源保存在唯一的 `config/eduwork.jsonc` 中；更换包内默认值不会覆盖用户保存的来源。

1. **首次安装**时，客户端将随包默认更新源写入 `config/eduwork.jsonc`，下载配置并校验签名、大小、摘要、组件和依赖，然后把机构配置写入同一文件。桌面成功启动后才提交内容修订。
2. **首次下载**必须取得有效配置。失败时可重试或导入签名离线配置包，Skills 包不能代替配置。
3. **已有安装**具备有效本地配置即可离线重启。
4. **旧版升级：** 将已验证内容与旧基础配置合成为一个生效文件。成功启动后清理本次确认未修改的旧版本配置和旧基础缓存；不扫描其他安装或凭据目录。
5. **配置更新：** 更新未修改的默认字段，保留手工修改、增加和删除，有冲突时提示字段路径。启动失败恢复唯一备份 `data/configuration/eduwork.previous.jsonc`，不生成更多副本。

Windows 配置位于安装目录的 `config/eduwork.jsonc`；macOS 位于 `~/Library/Application Support/<distribution>-electron/config/eduwork.jsonc`，不写入 `.app`。`data/content-updates/` 的签名下载内容和 `data/configuration/state.json` 的字段指纹、事务记录均为内部状态，不作为隐藏配置层。语法错误不会被远程配置静默修复；用户可以按[配置说明](CONFIGURATION.md)修改或恢复文件。

Windows 绿色版的程序目录需要可写。配置文件只读、文件占用或磁盘空间不足导致的写入失败，会保留同一签名内容的重试机会；修正本机问题后重新启动即可。启动窗口中的“重试下载”和“导入离线配置包”也可主动重试旧版记录为失败的最高已接收修订，无需删除 `data` 或换一份配置。重试仍验证发行方、渠道、签名、摘要、依赖和组件修订，不接受更低修订或同号的不同内容包。真正未通过桌面启动检查的内容仍会回退并停止自动重试。

## 软件升级时同步内容

已有有效机构配置的用户升级桌面版后，第一次启动会按当前渠道和新版本检查已启用的发行配置与 Skills，在启动工作台前使用兼容的签名内容。已经下载的待生效内容优先使用。单源检查一次，独立源并行检查，共用 4 秒网络预算。内容沿用原有验签、本地修改保护、启动确认与回退流程。发行方仍需按下文的顺序先发布兼容内容。

某个来源不可用时，另一个来源仍可生效。断网时继续使用可用的本地内容，旧技能不兼容时使用内置技能。因网络中断、超时或服务暂不可用而错过的来源，会在下次同版本、同渠道启动时再尝试一次。之后可在「关于」检查更新。启动回退的内容仍需用户明确重试或等待更高修订。

Windows 便携版正常更新也执行上述检查。首次安装、旧版数据导入、降级、用户自有配置、指定外部配置文件和自定义内容源保持原有流程。机构接入这项能力后应移除装配阶段的同类启动补丁，避免重复请求。

## 迁移旧配置源

更换配置地址时，可在引导文件中声明 `migrateFrom: ["https://downloads.example.org/old-content"]`，只填退役地址。迁移要求发行者、公钥均与新源一致。

客户端先校验并读取旧来源的有效配置，再切换到新源，等待新签名配置下载、验签与依赖检查完成后才启动 Host。新来源使用独立修订号。首次下载失败可以重试，未通过启动检查的配置按内容更新事务回退。已有本地修改和附加机构条目保留；迁移成功后仍只使用 `config/eduwork.jsonc` 和一份回退备份。此前尚未配置内容更新源的机构安装，也会在启用此声明后完成首次配置下载。

单源发行保留原迁移规则。关闭配置更新的安装不迁移。若退役源只分发配置，可将它列入 `configurationOnlySources`，让客户端在迁移时采用新的 Skills 默认值。此名单只能包含 `migrateFrom` 的地址，双源发行无需增补。

必须先部署新内容源，再分发包含迁移声明的软件；旧源需保留供旧软件使用。无需迁移时不要设置 `migrateFrom`。

## 离线包与发布顺序

`scripts/create-content-update.mjs` 为每份计划生成 `content-<revision>-offline.json`。双源模式下请将**配置**计划的离线包交给无法联网的用户，在首次启动窗口导入。导入遵循相同的渠道、签名、依赖、防倒退和启动检查规则，不接受普通未签名 JSONC。

发行时先准备并验证兼容目标程序、平台和工具能力的签名内容，再上传不可变内容包，最后切换相应渠道的 `latest.json`。确认全新安装可以获取配置后，再开放程序下载。验证至少覆盖全新安装、断网重启、旧配置升级和失败回退。含平台相关 Skills 时，需要逐平台验收，不能仅删除 `platforms` 限制就宣称兼容。

CI 中的桌面启动检查使用隔离的合成机构配置，不依赖真实学校服务；首次下载、签名和回退由本地合成测试覆盖。真实登录与目标平台体验仍需发布前验收。此功能解决配置交付；macOS 的 Developer ID 签名、公证和整包自动更新仍按 [Mac 说明](MACOS.md)分别处理。
