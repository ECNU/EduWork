# 构建与验证 / Build and validation

需要 Node.js 24.22.1+。开发依赖锁定 DSH 0.2.2-rc.3；技能选择使用其原生 Loader、Settings 和配置补丁机制，不修改 Runtime。旧宿主若没有可写设置接口，则技能选择页只读，不伪报保存成功。

```sh
npm ci
npm run check
python -B test/lean_patch_test.py
npm pack
```

`lib/`、`node_modules/` 与本机验收产物不提交。`check` 执行类型检查、构建、单元/DOM/实际原生配置测试、官方资源哈希校验及 Runtime 探针。探针使用真实注册表、工具执行器和文件服务，输入为合成工作区，不调用远程模型。Lean 的 Python 回归不要求安装 Lean。

测试覆盖技能选择保存、即时失效、重启恢复、卸载；术语多例句保留与清空、变更记录、跨工作区选择；论文批次合并与外部引用。它们不等同于桌面端到端验收，也不证明 Lean/Sage/MATLAB 等外部环境中的真实数学任务已通过。跨平台桌面和真实模型工作流须另外验收。

术语库脚本执行遵守调用会话的文件权限：只读时拒绝写入；工作区可写时把完整 Python argv 交给宿主进程沙箱；准备或执行失败不会退回无约束运行。脚本生成的 JSON、Excel、备份及其他隐式输出都受同一进程权限约束。没有沙箱策略的旧宿主维持原有行为。权限回归使用真实工具执行器与受控 runner 替身验证接口，不能代替各平台原生沙箱验收。

## 官方内容更新

1. 从官方仓库锁定完整 commit，取 `UPSTREAM.json` 指定根目录及根许可证。保留完整目录，不挑选删去脚本/测试/参考文件。
2. 更新每个文件的大小、Git blob 和 SHA-256，再更新 `SKILLS.json` 中的入口及 commit。嵌套子技能作为资源保留，不重复注册。
3. 官方内容不直接改写；确需修复时保存最小补丁、原因、原始与修改后哈希。当前只有 Lean 声明删除检查补丁。
4. 运行 `node scripts/verify-upstream.mjs`。Git 对 vendor 文件禁用换行转换，以免跨平台 checkout 改变字节。
5. 对实际 npm tarball 运行仓库 `scripts/packages/archive.mjs` 的验收。官方资源必须全部在包内且哈希匹配；仅这些已核验文件允许携带上游测试目录和上游示例路径。两处新增的 `.npmignore` 仅作为 npm 打包元数据，防止 npm 遗漏官方 `.gitignore`；位置见 `packagingOverlays`。

包包含完整官方资源，所以比原先的改编版大；发布前应再次检查 tarball 大小及许可。源码合并不更新产品锁、不发布 npm。后续装配锁定 npm 原包时，插件中心策略默认关闭 VeryMath；用户启用后才注册技能和工具。

## English

Use Node.js 24.22.1+ and the locked DSH 0.2.2-rc.3 dependencies. `npm run check` runs types, build, synthetic/DOM tests, real native-profile persistence checks, upstream hashes and a Runtime probe without remote model calls. `python -B test/lean_patch_test.py` tests the deletion guard without Lean. These are not native desktop or mathematical end-to-end acceptance.

Glossary scripts honor the calling session's file policy. Read-only mode refuses mutation; confined execution passes the complete Python argv to the host process sandbox, including implicit JSON/Excel/backup writes. Failures never fall back to unconfined execution. Legacy hosts without a sandbox policy retain their existing behavior. Runner doubles test the integration contract, not platform-native isolation.

Update official sources by immutable commit, preserve complete trees and licenses, regenerate hashes and entry metadata, and keep any modification as an explicit patch. Validate the actual npm archive, including all vendored support files. Publication and product assembly are separate; the product catalog makes the plugin opt-in when a published package is locked into a distribution.
