import React, { useEffect, useSyncExternalStore } from 'react'
import { ExtensionsController } from './controller.js'
import { icon, sectionManager, sectionSource } from './section.js'
import { preview } from './preview.js'
import { Details } from './Details.jsx'
import styles from './detail.module.css'

const h = React.createElement
const NS = 'eduwork-extensions'
const CONFIG_SLOT = 'eduwork.extensions.config'
export const inject = ['slots', 'locale', 'remote', 'remote:pluginManager', 'pluginSections']

const messages = {
  zh: {
    docs: '使用说明', retry: '重新读取', working: '正在应用更改…', protected: '此插件由当前部署管理。',
    loadFailed: '无法读取插件状态。', changeFailed: '未能确认更改已生效，请重新读取状态。',
    unavailable: '插件存在兼容或加载问题。', restartRequired: '配置已保存，重启应用后生效。',
    notApplied: '配置已保存，尚未确认运行状态。',
  },
  en: {
    docs: 'Guide', retry: 'Refresh', working: 'Applying changes…', protected: 'This deployment manages the plugin.',
    loadFailed: 'Could not read the plugin state.', changeFailed: 'Refresh to check if the change was applied.',
    unavailable: 'Plugin compatibility or loading problem.', restartRequired: 'Configuration saved. Restart the app to apply it.',
    notApplied: 'Configuration saved. Runtime state is not confirmed.',
  },
}

function ExtensionDetail({ entryId, clearSelection, controller, resolveText, renderFactorySlot, renderSlot, t, nativeText }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const row = state.rows.find(entry => entry.name === entryId && entry.availability === 'installation')
  const missing = !row && state.error !== 'loadFailed' && !state.loading
  useEffect(() => {
    // DSH retains the last selected key when a retry entry or package disappears.
    if (missing) clearSelection()
  }, [missing, clearSelection])
  if (missing) return null
  if (entryId === 'retry') return renderFactorySlot('plugins.detail.shell', {
    title: 'EduWork', notice: { message: t('loadFailed'), actionLabel: t('retry'), retryBusy: state.loading,
      onAction: () => controller.refresh() },
  })
  if (!row) return null
  const current = state.changedName === entryId
  const error = (state.error === 'loadFailed' || current) && state.error
  const notice = state.notices[entryId]
  const title = resolveText(row.title)
  const image = preview(entryId, resolveText({ zh: 'zh', en: 'en' }))
  const busy = current && state.busy
  return h('section', { key: entryId, className: styles.detail, 'aria-label': title },
    h('div', { className: styles.hero },
      h('div', null,
        renderFactorySlot('plugins.detail.shell', {
          title, description: resolveText(row.description), iconSrc: icon(row),
          statusTag: row.version ? nativeText('versionTag', { version: row.version }) : undefined,
          notice: error ? { message: t(error), actionLabel: t('retry'), retryBusy: state.loading,
            onAction: () => controller.refresh() } : undefined,
        }),
        h('div', { className: styles.action }, renderFactorySlot('plugins.detail.toggle', {
          label: title, checked: row.enabled, primary: true, busy,
          disabled: state.loading || state.busy || Boolean(row.readOnlyReason) ||
            state.error === 'loadFailed' || Boolean(row.error && !row.enabled),
          onChange: value => controller.setEnabled(entryId, value),
        })),
        row.error && h('p', { role: 'alert' }, t('unavailable')),
        row.readOnlyReason && h('p', null, t('protected')),
        (busy || notice) && h('p', { role: 'status' }, t(busy ? 'working' : notice))),
      image && renderFactorySlot('plugins.detail.preview', { image, title })),
    h(Details, { bundle: row, title, resolveText, t: nativeText, guide: t('docs') },
      row.enabled && !row.error && !notice && !error && !busy &&
        renderSlot(CONFIG_SLOT, {}, { entryKey: entryId })))
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, messages))
  const controller = new ExtensionsController(sectionManager(ctx.remote.pluginManager))
  ctx.effect(() => () => controller.dispose())
  const source = sectionSource(controller, ctx.locale, () => ctx.locale.bind(NS)('retry'))
  ctx.effect(() => ctx.pluginSections.register({ id: NS, order: -10, source }))
  ctx.slots.inject('plugins.section.detail', () => ctx.slots.register({
    name: 'plugins.section.detail', key: NS, locale: NS,
    children: { [CONFIG_SLOT]: { kind: 'keyed', scope: 'root' } },
    inject: () => ({ controller, nativeText: ctx.locale.bind('pluginManager'),
      resolveText: text => typeof text === 'string' || text == null ? text : ctx.locale.resolveText(text) }),
  }, ExtensionDetail))
  ctx.effect(() => {
    const refresh = () => { if (controller.listeners.size) void controller.refresh() }
    const off = [ctx.remote.$on('plugin-manager/changed', refresh), ctx.on('connection/reset', refresh)]
    return () => off.forEach(dispose => dispose())
  })
}
