export const RUNTIME_LAYOUT_LOOSE = 'loose'
export const RUNTIME_LAYOUT_ASAR_DSH = 'asar-dsh'

export function productRuntimeLayout(identity) {
  const layout = identity?.runtimeLayout
  if (layout === undefined || layout === RUNTIME_LAYOUT_LOOSE) return RUNTIME_LAYOUT_LOOSE
  if (layout === RUNTIME_LAYOUT_ASAR_DSH) return RUNTIME_LAYOUT_ASAR_DSH
  throw new Error(`Unsupported product runtime layout: ${String(layout)}`)
}

export function productRuntimeRelativePath(identity) {
  return productRuntimeLayout(identity) === RUNTIME_LAYOUT_ASAR_DSH ? 'app.asar/dsh' : 'd'
}
