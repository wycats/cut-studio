import type { StageField } from '../policy.ts';

export type TargetTrack = 'spotlights' | 'punches';
export type DragSource = 'scrub' | 'trim' | 'inset' | 'code';

export type Mode =
  | { kind: 'idle'; fullTake?: boolean }
  | { kind: 'playing' }
  | { kind: 'retargeting'; track: TargetTrack; index: number; fullTake?: boolean }
  | { kind: 'editingText'; field: StageField }
  | { kind: 'dragging'; source: DragSource };

export const idleMode: Mode = { kind: 'idle' };

export function isPlaying(mode: Mode): boolean {
  return mode.kind === 'playing';
}

export function isEditingText(mode: Mode): boolean {
  return mode.kind === 'editingText';
}

export function isDragging(mode: Mode): boolean {
  return mode.kind === 'dragging';
}
