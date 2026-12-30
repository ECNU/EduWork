export const repository = 'ECNU/EduWork'

// Each development root is installed independently.
// Studio retains its existing shared-services workspace and exact dependency contract.
export const packages = [
  { id: 'dsh-external-agents', name: '@eduwork/dsh-external-agents', directory: 'packages/dsh-external-agents', group: 'dsh-external-agents' },
  { id: 'dsh-decision', name: '@eduwork/dsh-decision', directory: 'packages/dsh-decision', group: 'dsh-decision' },
  { id: 'dsh-auto-approval', name: '@eduwork/dsh-auto-approval', directory: 'packages/dsh-auto-approval', group: 'dsh-auto-approval' },
  { id: 'dsh-annotation', name: '@eduwork/dsh-annotation', directory: 'packages/dsh-annotation', group: 'dsh-annotation' },
  { id: 'dsh-side-chat', name: '@eduwork/dsh-side-chat', directory: 'packages/dsh-side-chat', group: 'dsh-side-chat' },
  { id: 'dsh-message-edit', name: '@eduwork/dsh-message-edit', directory: 'packages/dsh-message-edit', group: 'dsh-message-edit' },
  { id: 'dsh-desktop-pet', name: '@eduwork/dsh-desktop-pet', directory: 'packages/dsh-desktop-pet', group: 'dsh-desktop-pet' },
  { id: 'dsh-literature', name: '@eduwork/dsh-literature', directory: 'packages/dsh-literature', group: 'dsh-literature' },
  { id: 'dsh-oidc', name: '@eduwork/dsh-oidc', directory: 'packages/dsh-oidc', group: 'dsh-oidc' },
  { id: 'dsh-memory', name: '@eduwork/dsh-memory', directory: 'packages/dsh-memory', group: 'dsh-memory' },
  { id: 'dsh-mail', name: '@eduwork/dsh-mail', directory: 'packages/dsh-mail', group: 'dsh-mail' },
  { id: 'dsh-knowledge-studio', name: '@eduwork/dsh-knowledge-studio', directory: 'packages/dsh-knowledge-studio', group: 'dsh-knowledge-studio' },
  { id: 'dsh-artifact-services', name: '@eduwork/dsh-artifact-services', directory: 'packages/dsh-knowledge-studio/packages/artifact-services', group: 'dsh-knowledge-studio' },
  { id: 'dsh-remote-access', name: '@eduwork/dsh-remote-access', directory: 'packages/dsh-remote-access', group: 'dsh-remote-access' },
  { id: 'dsh-calendar', name: '@eduwork/dsh-calendar', directory: 'dsh-plugins/calendar', group: 'dsh-calendar' },
  { id: 'dsh-calendar-subscriptions', name: '@eduwork/dsh-calendar-subscriptions', directory: 'dsh-plugins/calendar-subscriptions', group: 'dsh-calendar-subscriptions' },
  { id: 'dsh-academic-calendar', name: '@eduwork/dsh-academic-calendar', directory: 'packages/dsh-academic-calendar', group: 'dsh-academic-calendar' },
  { id: 'dsh-verymath', name: '@eduwork/dsh-verymath', directory: 'packages/dsh-verymath', group: 'dsh-verymath' },
  { id: 'dsh-diagram', name: '@eduwork/dsh-diagram', directory: 'packages/dsh-diagram', group: 'dsh-diagram' },
  { id: 'dsh-webapp-pool', name: '@eduwork/dsh-webapp-pool', directory: 'packages/dsh-webapp-pool', group: 'dsh-webapp-pool', inProduct: false },
]
// The desktop installs these from npm, each with a receipt in the DSH candidate.
export const productPackages = packages.filter(p => p.inProduct !== false)
export const groups = [...new Set(packages.map(p => p.group))]
// Also checked on Windows: these plugins handle the host's own paths, which differ there.
export const windowsGroups = ['dsh-auto-approval', 'dsh-diagram', 'dsh-webapp-pool']

// Native package checks consume a prepared DSH Runtime via each package's existing entry point.
export const runtimeChecks = new Map([
  ['dsh-decision', 'EDUWORK_DECISION_RUNTIME'],
  ['dsh-auto-approval', 'EDUWORK_AUTO_APPROVAL_RUNTIME'],
  ['dsh-side-chat', 'EDUWORK_SIDE_CHAT_RUNTIME'],
  ['dsh-message-edit', 'EDUWORK_MESSAGE_EDIT_RUNTIME'],
  ['dsh-calendar', 'EDUWORK_TEST_RUNTIME'],
  ['dsh-calendar-subscriptions', 'EDUWORK_TEST_RUNTIME'],
  ['dsh-academic-calendar', 'EDUWORK_TEST_RUNTIME'],
  ['dsh-diagram', 'EDUWORK_TEST_RUNTIME'],
])

export function selectPackage(id) {
  const selected = packages.find(p => p.id === id)
  if (!selected) throw new Error(`Unknown package: ${id}. Choose ${packages.map(p => p.id).join(', ')}`)
  return selected
}
export function changedGroups(files) {
  const result = new Set()
  for (const raw of files) {
    const file = raw.replaceAll('\\', '/')
    if (/^packages\/[^/]+\/(?:README(?:_EN)?|AGENTS)\.md$/.test(file)) continue
    if (file.startsWith('scripts/packages/') || file === 'tests/package-maintenance.test.mjs' || /^\.github\/workflows\/packages(?:-release)?\.yml$/.test(file)) {
      groups.forEach(group => result.add(group))
    }
    // These package checks install this Runtime to exercise their mounted plugins.
    if (/^third_party\/dsh\/[^/]+\/(?:npm-runtime\/|LOCK\.json$)/.test(file)
      || file === 'scripts/dsh030/check.mjs' || file === 'dsh-desktop/scripts/prepare-dsh-runtime.mjs') {
      for (const group of runtimeChecks.keys()) result.add(group)
    }
    for (const entry of packages) if (file.startsWith(entry.directory + '/')) result.add(entry.group)
    if (file.startsWith('dsh-plugins/calendar/')) {
      result.add('dsh-calendar-subscriptions')
      result.add('dsh-academic-calendar')
    }
    // Side chat consumes the annotation selection service when both are enabled.
    if (file.startsWith('packages/dsh-annotation/')) result.add('dsh-side-chat')
  }
  return groups.filter(group => result.has(group))
}
const sourceDocumentation = /^(?:AGENTS|CONTRIBUTING|README(?:_EN)?|RELEASE-CHECKLIST(?:_EN)?)\.md$/
const productRoots = /^(?:assets|config|dsh-desktop|dsh-electron|dsh-host|dsh-plugins|dsh-presets|dsh-skills|scripts|tests|third_party)\//
const productWorkflowFiles = new Set([
  '.github/workflows/validate-local-web.yml',
  '.github/workflows/validate-pinned-dsh-source.yml',
  '.github/actions/desktop-cache-restore/action.yml',
  '.github/actions/desktop-cache-save/action.yml',
])
const nonProductWorkflowFiles = new Set([
  '.github/workflows/website.yml',
  '.github/workflows/packages-release.yml',
])
const macosDmgPackagingPath = /^(?:scripts\/macos-dmg\/|scripts\/prepare-macos-dmg\.mjs$|tests\/prepare-macos-dmg\.test\.mjs$)/

export function selectProductChecks(files, { receiptOnly = false, full = false, reason = '' } = {}) {
  const buildInputs = [], integrationInputs = [], unknown = []
  for (const file of files) {
    if (sourceDocumentation.test(file) || /^(?:docs|website|updates)\//.test(file)) continue
    if (nonProductWorkflowFiles.has(file)) continue
    if (file === 'source-receipt.json' && receiptOnly) continue
    if (macosDmgPackagingPath.test(file)) {
      // DMG packaging is verified by validate-desktop-publisher/macos-updates and desktop builds, not DSH integration.
      buildInputs.push(file)
      continue
    }
    if (packages.some(entry => file.startsWith(`${entry.directory}/`))) {
      // The desktop configuration host consumes this model directly; both desktop
      // checks also exercise the calendar plugin sources in an assembled Runtime.
      if (file.startsWith('dsh-plugins/calendar') || file === 'packages/dsh-academic-calendar/lib/model.js') {
        buildInputs.push(file)
        integrationInputs.push(file)
        continue
      }
      // Windows native assets are prepared from this source catalog before npm assembly.
      if (file === 'packages/dsh-knowledge-studio/packages/artifact-services/lib/transcription-components.js') buildInputs.push(file)
      // These integration checks read the checkout, rather than the installed npm package.
      if (/^packages\/(?:dsh-desktop-pet|dsh-memory|dsh-knowledge-studio|dsh-oidc|dsh-mail)\//.test(file)
        || file === 'packages/dsh-literature/scripts/probe-runtime.mjs'
        || packages.some(entry => file === `${entry.directory}/package.json`)) integrationInputs.push(file)
      continue
    }
    buildInputs.push(file)
    integrationInputs.push(file)
    if (!productRoots.test(file) && !productWorkflowFiles.has(file) && file !== 'source-receipt.json'
      && !['LICENSE', 'LICENSE-MIT', 'LICENSING.md', 'THIRD_PARTY_NOTICES.md'].includes(file)) unknown.push(file)
  }
  const allPackages = full || unknown.length > 0 || files.some(file => ['scripts/ci-changes.mjs', 'scripts/ci-result.mjs', 'tests/ci-changes.test.mjs'].includes(file))
  const selectedGroups = allPackages ? groups : changedGroups(files)
  return {
    build: full || buildInputs.length > 0,
    integration: full || integrationInputs.length > 0,
    groups: selectedGroups,
    // The npm package check matrix: one job per group and runner.
    checks: selectedGroups.flatMap(group => ['ubuntu-latest', ...windowsGroups.includes(group) ? ['windows-latest'] : []].map(os => ({ package: group, os }))),
    packages: selectedGroups.length > 0,
    reasons: {
      build: full ? [reason] : buildInputs.length ? buildInputs : ['No product assembly inputs changed'],
      integration: full ? [reason] : integrationInputs.length ? integrationInputs : ['No integration inputs changed'],
      packages: allPackages ? [reason || 'Shared CI configuration or unknown paths changed'] : selectedGroups,
    },
  }
}

export function needsProductBuild(files, options) {
  return selectProductChecks(files, options).build
}
