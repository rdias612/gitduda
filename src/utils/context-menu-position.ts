/** Place a fixed context menu at its anchor while keeping it in the window. */
export function positionContextMenu(menu: HTMLElement, x: number, y: number): void {
  const { width, height } = menu.getBoundingClientRect();
  const maxLeft = Math.max(0, window.innerWidth - width);
  const maxTop = Math.max(0, window.innerHeight - height);
  const opensAbove = y > maxTop && y >= height;
  menu.style.left = `${Math.max(0, Math.min(x, maxLeft))}px`;
  menu.style.top = `${Math.max(0, Math.min(opensAbove ? y - height : y, maxTop))}px`;
}
