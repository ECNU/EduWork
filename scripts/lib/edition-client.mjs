// Injected client modules are loaded by DSH's ModuleLoader. Bundling their
// implementation again pulls UI build dependencies into a runtime-only tree.
export function editionClientExternals(manifest) {
  const injected = manifest.dsh?.client?.inject ?? []
  if (!Array.isArray(injected) || injected.some(name => typeof name !== 'string' || !name)) throw Error('Invalid edition client injection list')
  return [...new Set(['react', 'react/*', 'react-dom', 'react-dom/*', '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-client-ui-slots', '@deepseek-ai/dsh-client-store', ...injected])]
}
