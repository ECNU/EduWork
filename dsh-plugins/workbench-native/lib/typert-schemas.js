import { z } from 'zod'
const pkg = '@eduwork/workbench-native'
const codec = (name, schema) => ({ mode: 'strict', create() { return this.schema }, typeSymbol: `${pkg}#${name}`, schema })
const row = z.object({ name: z.string(), description: z.string(), displayName: z.string().max(128).optional(), displayDescription: z.string().max(1024).optional(), source: z.enum(['builtin','personal']), available: z.boolean(), requirement: z.string(), removable: z.boolean() }).strict()
const update = z.object({ policies: z.array(z.string()).optional() }).catchall(z.union([z.string(), z.number(), z.boolean()])).optional()
const portableMigration = z.object({ mode: z.literal('same-version'), version: z.string(), bytes: z.number(), busy: z.boolean(),
  state: z.enum(['available','downloading','verifying','ready','applying','error']), downloadedBytes: z.number().optional(),
  totalBytes: z.number().optional(), cancellable: z.boolean(), error: z.string().optional(), retryDownload: z.boolean().optional(),
  failedOperation: z.enum(['download','install']).optional() }).strict().optional()
const importJob = codec('ImportJob', z.object({ id: z.string(), state: z.enum(['idle','scanning','ready','running','complete','error']), message: z.string(), total: z.number(), completed: z.number(), imported: z.number(), skipped: z.number(), conflicts: z.number(), files: z.number(), warnings: z.array(z.string()), report: z.string(), source: z.string(), sourceVersion: z.string(), targetFormat: z.number(), formats: z.array(z.number()), scanned: z.number(), found: z.number(), excluded: z.number(), olderCopies: z.number(), failed: z.number(), issues: z.array(z.object({ path: z.string(), category: z.enum(['unsupported','invalid']), reason: z.string() }).strict()) }).strict())
export const descriptors = [
  ['notificationView', [{ name: 'view', wire: 'view', source: 'json', codec: codec('NotificationView', z.object({ sessionId: z.string().max(256), visible: z.array(z.object({ source: z.string().max(96), scope: z.string().max(256), target: z.unknown() }).strict()).max(32).optional(), openedKey: z.string().max(600).optional() }).strict()) }], codec('NotificationState', z.object({
    desktop: z.boolean(), delivery: z.enum(['available','unavailable']), pluginProtocol: z.number().optional(),
    sources: z.array(z.object({ id: z.string(), label: z.string(), enabled: z.boolean(), events: z.array(z.object({ id: z.string(), label: z.string(), enabled: z.boolean() }).strict()) }).strict()).optional(),
    target: z.union([z.object({ key: z.string(), sessionId: z.string() }).strict(), z.object({ key: z.string(),
      plugin: z.object({ key: z.string(), revision: z.number(), source: z.string(), scope: z.string(), action: z.string(), target: z.unknown() }).strict() }).strict()]).nullable(),
  }).strict())],
  ['migrationNotice', [
    { name: 'request', wire: 'request', source: 'json', codec: codec('MigrationNoticeRequest', z.discriminatedUnion('action', [
      z.object({ action: z.literal('migration-notice-status') }).strict(),
      z.object({ action: z.literal('dismiss-migration-notice') }).strict(),
      z.object({ action: z.literal('open-migration-directory'), target: z.enum(['program','data','legacy']) }).strict(),
      z.object({ action: z.literal('preview-legacy-cleanup') }).strict(),
      z.object({ action: z.literal('confirm-legacy-cleanup') }).strict(),
    ])) },
  ], codec('MigrationNotice', z.discriminatedUnion('available', [
    z.object({ available: z.literal(false), dismissed: z.literal(false), showOnStartup: z.boolean(),
      dataLayout: z.enum(['portable', 'installed']).optional(), programDir: z.string().optional(), dataDir: z.string().optional(), error: z.string().optional() }).strict(),
    z.object({ available: z.literal(true), dismissed: z.boolean(), showOnStartup: z.boolean(), createdAt: z.string(), sourceVersion: z.string(), programDir: z.string(),
      dataLayout: z.literal('installed').optional(), sameVersion: z.boolean().optional(),
      canCleanLegacy: z.boolean().optional(),
      cleanup: z.object({
        files: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        cancelled: z.literal(true).optional(), completed: z.literal(true).optional(),
      }).strict().refine(value => !(value.cancelled && value.completed)).optional(),
      dataDir: z.string(), legacyDir: z.string(), legacyExists: z.boolean(), error: z.string().optional(),
      workspacesMovedTotal: z.number().int().nonnegative(), workspacesMissingTotal: z.number().int().nonnegative(),
      workspacesDetailFile: z.string(), workspacesDetailUnavailable: z.boolean(),
      workspacesMoved: z.array(z.object({ id: z.string(), from: z.string(), to: z.string() }).strict()),
      workspacesMissing: z.array(z.object({ id: z.string(), path: z.string() }).strict()) }).strict(),
  ]))],
  ['inspectImport', [{ name: 'path', wire: 'path', source: 'json', codec: codec('ImportPath', z.string().min(1)) }], importJob],
  ['cancelImport', [], importJob],
  ['importData', [{ name: 'path', wire: 'path', source: 'json', codec: codec('ImportPath', z.string().min(1)) }], importJob],
  ['importStatus', [], importJob],
  ['catalog', [], codec('Catalog', z.object({ skills: z.array(row) }).strict())],
  ['desktop', [{ name: 'action', wire: 'action', source: 'json', codec: codec('Action', z.enum(['status','check-updates','diagnostics','download-update','schedule-update','install-update','use-stable-updates','use-development-updates','download-content-update','restart-content-update','enable-automatic-download','disable-automatic-download','enable-software-updates','disable-software-updates','download-portable-migration','install-portable-migration','cancel-portable-migration'])) }], codec('Desktop', z.object({ shell: z.string(), phase: z.string(), message: z.string(), version: z.string().optional(), url: z.string().optional(), report: z.string().optional(), archive: z.string().optional(), filename: z.string().optional(), update, contentUpdate: update, portableMigration,
    portableMigrationHint: z.enum(['check', 'restart', 'offline', 'unavailable']).optional() }).strict())],
].map(([method, parameters, result]) => ({ id: `${pkg}#workbench/${method}`, service: 'workbench', namespace: 'workbench', method, invocation: { kind: 'direct' }, parameters, result, sourceLocation: { file: 'lib/index.js', line: 1, column: 1 } }))
