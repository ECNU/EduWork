// Electron fixes the backend to native. Leave the dialog, selection and
// cancellation lifecycle to DSH's native factory and the workspace owner.
window.__ModuleLoader__.load({
  id: '@eduwork/desktop-directory-flow',
  factory() {
    function DirectoryFlow({ renderFactorySlot, open, busy, onPicked, onCancel, onError }) {
      return renderFactorySlot('directory.browser.native', { open, busy, onPicked, onCancel, onError }, { fallback: null })
    }
    return {
      inject: ['slots', 'remoteAccess'],
      apply(ctx) {
        ctx.remoteAccess.whenAccess('directoryPicker/pick', function* () {
          for (const name of [
            'sidebar.workspaces.directoryFlow',
            'conversation.hero.workspace.directoryFlow',
            'workspace.picker.directoryFlow',
            'workspace.dialogs.directoryFlow',
          ]) {
            yield ctx.slots.inject(name, () => ctx.slots.register({ name }, DirectoryFlow))
          }
        })
      },
    }
  },
})
