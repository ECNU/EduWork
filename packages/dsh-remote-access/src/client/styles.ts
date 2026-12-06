import type { CSSProperties } from 'react'

export const primary = 'var(--dsw-alias-label-primary, #221b18)'
export const secondary = 'var(--dsw-alias-label-secondary, #746762)'
export const border = 'var(--dsw-alias-border-l2, #e7dfda)'
export const layer = 'var(--dsw-alias-bg-layer-1, #fffdfb)'
export const accent = 'var(--chatecnu-logo-accent, var(--dsw-alias-state-business-primary, #9f2636))'
export const danger = 'var(--dsw-alias-state-error-primary, #a82332)'
export const note: CSSProperties = { margin: '4px 0 0', color: secondary, fontSize: 12, lineHeight: 1.6 }
export const section: CSSProperties = { padding: '14px 0', borderBottom: `1px solid ${border}` }
export const heading: CSSProperties = { margin: '0 0 10px', fontSize: 14, fontWeight: 600 }
export const button: CSSProperties = { border: `1px solid ${border}`, borderRadius: 8, padding: '6px 12px', background: layer, color: primary, fontSize: 13, cursor: 'pointer', whiteSpace: 'nowrap' }
export const strong: CSSProperties = { ...button, borderColor: accent, background: accent, color: '#fff' }
export const input: CSSProperties = { width: '100%', maxWidth: 360, boxSizing: 'border-box', border: `1px solid ${border}`, borderRadius: 8, padding: '6px 10px', background: layer, color: primary, fontSize: 13 }
export const row: CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }
