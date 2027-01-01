import semver from 'semver'
import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { firstRunPending } from './first-run.mjs'
import { migrationIntentStore, readPortableMigrationReceipt, sameMigrationPath } from './first-run-migration-intent.mjs'
import { importPortableData, inspectPortableSource } from './portable-import.mjs'

export function installedMigrationIntent({ platform = process.platform, dataLayout, openStore = migrationIntentStore, isolateInvalid = true, ...options }) {
  if (platform !== 'win32' || dataLayout !== 'installed') return
  try {
    const store = openStore({ ...options, platform })
    const intent = store.read({ isolateInvalid })
    if (intent) return { store, intent }
  } catch (error) { return { error } }
}

export async function resolveInstalledMigration({ targetRoot, version, intent, store, error,
  approval, confirmImport, conflict, failed, useProgress, finish = async () => {}, createTarget,
  inspect = inspectPortableSource, importSource = importPortableData }) {
  const pending = () => firstRunPending({ userRoot: targetRoot, platform: 'win32', dataLayout: 'installed' })
  const checkIntent = () => {
    if (JSON.stringify(store.read()) !== JSON.stringify(intent)) throw Error('迁移意图已变更，请退出后重试')
  }
  const clear = async () => {
    checkIntent()
    if (!await store.remove(intent.id)) throw Error('迁移意图已变更，请退出后重试')
  }
  const settle = async receipt => {
    await finish(receipt)
    await clear()
    return { action: 'imported', receipt }
  }
  const decide = async () => {
    const receipt = readPortableMigrationReceipt(targetRoot, { ...intent, intentId: intent.id })
    if (receipt) {
      await rm(join(targetRoot, '.eduwork-import-progress.json'), { force: true }).catch(() => {})
      return settle(receipt)
    }
    if (!await conflict()) return { action: 'cancel' }
    await clear()
    return { action: 'relaunch' }
  }
  let release, intentStable = false
  try {
    if (error) throw error
    release = await store.claim(intent.id)
    checkIntent()
    intentStable = true
    if (!await pending()) return await decide()
    if (!semver.valid(version) || semver.lt(version, intent.installerVersion)) throw Error('安装版版本低于迁移所需版本，请更新后重试')
    const source = await inspect({ sourceRoot: intent.sourceRoot, distribution: intent.distribution })
    if (!sameMigrationPath(source.root, intent.sourceRoot) || source.version !== intent.sourceVersion) throw Error('旧客户端目录或版本与迁移意图不符')
    // The portable helper may launch an already installed copy directly.
    // Only Setup's digest of this exact serialized intent skips the prompt.
    const digest = createHash('sha256').update(JSON.stringify(intent) + '\n').digest('hex')
    if (approval !== digest && !await confirmImport()) {
      await clear()
      return { action: 'cancel' }
    }
    checkIntent()
    let receipt
    try {
      receipt = await useProgress(onProgress => importSource({ sourceRoot: source.root, targetRoot,
        distribution: intent.distribution, intentId: intent.id, sourceVersion: intent.sourceVersion, onProgress }))
    } catch (error) {
      if (!await pending()) return await decide()
      throw error
    }
    return await settle(receipt)
  } catch (error) {
    let canAbandon = intentStable
    if (canAbandon) {
      try { checkIntent() } catch { canAbandon = false }
    }
    const recovery = await failed(error, { canAbandon, intent, targetRoot, version })
    if (canAbandon && recovery === 'abandon') {
      try {
        checkIntent()
        await createTarget()
        await clear()
        return { action: 'fresh' }
      } catch (recoveryError) {
        await failed(recoveryError, { canAbandon: false, intent, targetRoot, version })
      }
    }
    return { action: 'cancel' }
  } finally { await release?.() }
}

export function installedMigrationDialogs(showMessageBox) {
  return {
    confirmImport: async () => (await showMessageBox({ type: 'question', title: '切换到标准安装版',
      message: '将便携版的会话、附件、设置和登录凭据复制到安装版，然后打开安装版？',
      detail: '安装版已有数据不会自动合并。迁移成功后请从桌面或开始菜单打开安装版。取消后仍可从原入口使用便携版，原便携目录会保留。',
      buttons: ['迁移并打开', '暂不迁移'], cancelId: 1, defaultId: 1, noLink: true })).response === 0,
    conflict: async () => (await showMessageBox({ type: 'warning', title: '安装版已有数据',
      message: '安装版目录中已存在数据，系统不会自动覆盖或合并。',
      detail: '选择「保留现有安装版」将结束本次迁移并直接打开安装版，原便携目录保持原样；选择「退出以便核对」将暂不启动，可核对数据目录或打开旧便携版取消本次迁移。',
      buttons: ['保留现有安装版', '退出以便核对'], cancelId: 1, defaultId: 1, noLink: true })).response === 0,
    failed: async (error, { canAbandon = false, intent, targetRoot, version } = {}) => {
      const context = intent && targetRoot
        ? `来源：${intent.sourceRoot}\n目标：${targetRoot}\n版本：旧版 ${intent.sourceVersion}，当前安装版 ${version ?? '未知'}，迁移要求至少 ${intent.installerVersion}`
        : ''
      const detail = [error.message, context, canAbandon
        ? '迁移记录仍保留。退出后可以重新打开安装版重试，也可以放弃本次迁移并打开安装版。原便携目录保持原样。'
        : '迁移记录仍保留。请重新打开安装版继续，或回到旧版重新发起迁移。'].filter(Boolean).join('\n\n')
      const buttons = canAbandon ? ['退出并稍后重试', '放弃迁移并打开安装版'] : ['退出']
      const { response } = await showMessageBox({ type: 'error', title: '迁移未完成', message: '迁移未完成，原便携目录未修改。',
        detail, buttons, defaultId: 0, cancelId: 0, noLink: true })
      return canAbandon && response === 1 ? 'abandon' : 'retry'
    },
  }
}
