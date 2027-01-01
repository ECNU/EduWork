import { useId, useLayoutEffect, useRef, useState } from 'react'
import { SegmentedTabs, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { icon } from './section.js'
import styles from './detail.module.css'

const phases = {
  pending: ['idle', 'rowPhasePending'], loading: ['ongoing', 'rowPhaseLoading'],
  active: ['done', 'rowPhaseActive'], failed: ['error', 'rowPhaseFailed'],
  unloading: ['ongoing', 'rowPhaseUnloading'],
}

function Components({ bundle, resolveText, t }) {
  const { rows } = bundle
  return <section className={styles.components} data-plugin-rows="">
    <div className={styles.heading}>
      <h4>{t('partsLabel')}</h4>
      {rows.length > 0 && <span>{t('partsCountTotal', { count: String(rows.length) })}</span>}
    </div>
    {!rows.length && <p>{t('partsEmpty')}</p>}
    <ul>
      {rows.map(row => {
        const title = resolveText(row.meta?.title) || row.moduleName
        const description = resolveText(row.meta?.description)
        const [state, label] = row.live?.enabled
          ? phases[row.live.fiberPhase] ?? ['idle', 'rowStateIdle'] : ['idle', 'partOff']
        return <li key={row.rowId} data-plugin-row={row.entryId ?? row.rowId}>
          <span className={styles.icon}><img width="30" height="30" src={row.meta?.icon || icon(bundle)} alt="" /></span>
          <div className={styles.component}>
            <strong>{title}</strong>
            {description && <span>{description}</span>}
            {title !== row.rowId && <code>{row.rowId}</code>}
            {title !== row.moduleName && <code>{row.moduleName}</code>}
            {row.live?.diagnostic && <span role="status">{row.live.diagnostic}</span>}
          </div>
          <span className={styles.status}><StateDot state={state} />{t(label)}</span>
        </li>
      })}
    </ul>
  </section>
}

// The public detail factories cover the hero, preview and activation control.
// Keep settings mounted when moving version information into a narrow-screen tab.
export function Details({ bundle, title, resolveText, t, guide, children }) {
  const id = useId()
  const nav = useRef(null)
  const [compact, setCompact] = useState(false)
  const [info, setInfo] = useState(false)
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width
      if (!width) return
      setCompact(width <= 740)
      if (width > 740) setInfo(false)
    })
    observer.observe(nav.current)
    return () => observer.disconnect()
  }, [])
  const tab = (value, label) => ({ value, label, id: id + value, panelId: id + value + '-panel' })
  const settings = tab('settings', t('unifiedSettings'))
  const versions = tab('information', t('versionsTitle'))
  return <>
    <div className={styles.navigation} ref={nav}>
      <SegmentedTabs className={styles.tabs} label={title} items={compact ? [settings, versions] : [settings]}
        value={info ? versions.value : settings.value} onChange={value => setInfo(value === versions.value)} />
    </div>
    <div className={styles.columns}>
      <div role="tabpanel" id={settings.panelId} aria-labelledby={settings.id} hidden={info}>
        {children}
        <div className={styles.parts}>
          <Components bundle={bundle} t={t} resolveText={resolveText} />
        </div>
      </div>
      <aside className={styles.facts} data-plugin-versions="" hidden={compact && !info} id={versions.panelId}
        role={compact ? 'tabpanel' : 'complementary'} aria-labelledby={compact ? versions.id : undefined}>
        <h4>{versions.label}</h4>
        <dl>
          {bundle.version && <div><dt>{t('sourceVersion')}</dt><dd>{bundle.version}</dd></div>}
          <div><dt>{t('sourceSpec')}</dt><dd>{bundle.source || t('sourceBuiltIn')}</dd></div>
          <div><dt>{t('sourcePackageName')}</dt><dd><code data-plugin-name="">{bundle.name}</code></dd></div>
        </dl>
        <a href={bundle.documentation} target="_blank" rel="noreferrer">{guide}</a>
      </aside>
    </div>
  </>
}
