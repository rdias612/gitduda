/**
 * Drag and Drop Service
 * Manages drag-and-drop operations across the application
 */

export type DragItemType = 'branch' | 'commit' | 'file'

export interface DragItem {
  type: DragItemType
  data: unknown
}

export type DropAction = 'merge' | 'rebase' | 'cherry-pick' | 'stage' | 'unstage'

export interface DropZone {
  element: HTMLElement
  accepts: DragItemType[]
  action: DropAction
  onDrop: (item: DragItem) => void
}

class DragDropService {
  private currentDrag: DragItem | null = null
  private dropZones: Set<DropZone> = new Set()
  private activeDropZone: DropZone | null = null

  /**
   * Start a drag operation
   */
  startDrag(item: DragItem): void {
    this.currentDrag = item
    document.body.classList.add('dragging')
    document.body.dataset.dragType = item.type
  }

  /**
   * End the current drag operation
   */
  endDrag(): void {
    this.currentDrag = null
    this.activeDropZone = null
    document.body.classList.remove('dragging')
    delete document.body.dataset.dragType
  }

  /**
   * Get the current drag item
   */
  getCurrentDrag(): DragItem | null {
    return this.currentDrag
  }

  /**
   * Register a drop zone
   */
  registerDropZone(zone: DropZone): () => void {
    this.dropZones.add(zone)
    return () => this.dropZones.delete(zone)
  }

  /**
   * Check if a drop zone accepts the current drag
   */
  canDrop(zone: DropZone): boolean {
    if (!this.currentDrag) return false
    return zone.accepts.includes(this.currentDrag.type)
  }

  /**
   * Set the active drop zone
   */
  setActiveDropZone(zone: DropZone | null): void {
    this.activeDropZone = zone
  }

  /**
   * Get the active drop zone
   */
  getActiveDropZone(): DropZone | null {
    return this.activeDropZone
  }

  /**
   * Execute a drop on the active zone
   */
  executeDrop(): boolean {
    if (!this.currentDrag || !this.activeDropZone) return false
    if (!this.canDrop(this.activeDropZone)) return false

    this.activeDropZone.onDrop(this.currentDrag)
    this.endDrag()
    return true
  }

  /**
   * Create drag data for dataTransfer
   */
  createDragData(item: DragItem): string {
    return JSON.stringify(item)
  }

  /**
   * Parse drag data from dataTransfer
   */
  parseDragData(data: string): DragItem | null {
    try {
      return JSON.parse(data) as DragItem
    } catch {
      return null
    }
  }
}

// Singleton instance
export const dragDropService = new DragDropService()

