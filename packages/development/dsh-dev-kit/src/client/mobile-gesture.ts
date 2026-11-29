/**
 * Where a phone press must not be read as a drag.
 *
 * The surface drags decide direction, threshold and handover themselves; this module
 * keeps only the shared question of where a press may start. `[contenteditable]` covers
 * the composer and the other editors, the mask is the open drawer's scrim, and the
 * card's own panel is excluded unless the caller is that card's closing drag.
 */
/** Editors that always own their own drag, closing gesture or not. */
const CONTROL_PARTS = ['input', 'textarea', 'select', '[contenteditable]:not([contenteditable="false"])']

/** The controls and surfaces that own their own drag. */
const BLOCKING_PARTS = [...CONTROL_PARTS, '[role="menu"]', '[role="dialog"]', '[role="listbox"]', '[data-sidebar-mask]']
/** The card covers the page, so an opening swipe must never start on it. */
const CARD_PANEL = '[data-sidebar-right-panel]'
const BLOCKING_SELECTOR = [...BLOCKING_PARTS, CARD_PANEL].join(',')

/** How far up the tree a scroll container is looked for. */
const SCROLL_ANCESTOR_LIMIT = 24

/**
 * Whether this pointerdown must be left alone.
 * @param target - the event target.
 * @param options - `insideCard` drops the panel exclusion, because a closing drag
 *   starts on the card itself; `allowMask` drops the drawer's scrim for the same
 *   reason, since the scrim is what the finger actually lands on over an open drawer.
 * @returns true when the press belongs to a control or a horizontal scroller.
 */
export function blocksGesture(
  target: EventTarget | null,
  options: { readonly insideCard?: boolean; readonly allowMask?: boolean; readonly closing?: boolean } = {},
): boolean {
  if (!(target instanceof Element)) return false
  // Closing a surface starts on the surface, so only a real editor keeps the press:
  // its own menus, dialogs and lists are content the drag may begin on.
  const parts =
    options.closing === true
      ? BLOCKING_PARTS.filter((part) => CONTROL_PARTS.includes(part))
      : options.allowMask === true
        ? BLOCKING_PARTS.filter((part) => part !== '[data-sidebar-mask]')
        : BLOCKING_PARTS
  if (target.closest((options.insideCard === true ? parts : [...parts, CARD_PANEL]).join(',')) !== null) return true
  let node: Element | null = target
  for (let depth = 0; node !== null && depth < SCROLL_ANCESTOR_LIMIT; depth++) {
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : undefined
    const scrollsSideways =
      style !== undefined &&
      (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
      node.scrollWidth > node.clientWidth + 4
    if (scrollsSideways) return true
    node = node.parentElement
  }
  return false
}
