/**
 * 面板几何纯计算：拖拽/窗口缩放后的位置收拢。纯函数，不依赖 DSH/DOM。
 *
 * 保留自浮层版本的几何常量；右侧栏 pane 不再使用
 * 对齐：拖拽、窗口缩放、跨屏恢复共用同一套边界，保证面板始终完全在视口内。
 */

/** 面板高度（浮层版本遗留常量，pane 版本未使用）。 */
export function panelHeightOf(viewportHeight: number): number {
  return Math.min(viewportHeight * 0.75, viewportHeight - 80)
}

/**
 * 把 (left, top) 收拢进当前视口：左边界 ≥ 0、右边界不越过
 * viewportWidth - panelWidth、下边界不越过 viewportHeight - panelHeight。
 * 视口比面板还小时边界为 0，至少保证左上角在视口内。
 */
export function clampPanelPosition(
  viewportWidth: number,
  viewportHeight: number,
  panelWidth: number,
  panelHeight: number,
  left: number,
  top: number,
): { left: number; top: number } {
  const maxLeft = Math.max(0, viewportWidth - panelWidth)
  const maxTop = Math.max(0, viewportHeight - panelHeight)
  return {
    left: Math.max(0, Math.min(maxLeft, left)),
    top: Math.max(0, Math.min(maxTop, top)),
  }
}
