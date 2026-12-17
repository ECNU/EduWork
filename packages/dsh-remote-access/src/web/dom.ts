export type Child = Node | string | false | undefined

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props)
  element.append(...children.filter(child => child !== false && child !== undefined))
  return element
}

export const note = (content: string): HTMLParagraphElement => h('p', { className: 'note', textContent: content })

export async function copyText(value: string, box: HTMLElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value)
    return true
  } catch {
    // Some apps' pages have no Clipboard API, or refuse it; copying a selection still works in most of them.
    getSelection()?.selectAllChildren(box)
    return document.execCommand('copy')
  }
}
