import type { StageField } from '../policy.ts';

export type TargetTool = 'spotlights' | 'punches';
export type DragSource = 'scrub' | 'trim' | 'inset' | 'code';

export type Mode =
  | { kind: 'idle' }
  | { kind: 'playing' }
  | { kind: 'targeting'; tool: TargetTool; append?: boolean }
  | { kind: 'editingText'; field: StageField }
  | { kind: 'dragging'; source: DragSource };

export const idleMode: Mode = { kind: 'idle' };

export function activeTool(mode: Mode): TargetTool | null {
  return mode.kind === 'targeting' ? mode.tool : null;
}

export function isAppendingTarget(mode: Mode): boolean {
  return mode.kind === 'targeting' && Boolean(mode.append);
}

export function isPlaying(mode: Mode): boolean {
  return mode.kind === 'playing';
}

export function isEditingText(mode: Mode): boolean {
  return mode.kind === 'editingText';
}

export function isDragging(mode: Mode): boolean {
  return mode.kind === 'dragging';
}
