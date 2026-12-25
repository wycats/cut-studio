/**
 * VS Code scene authoring SDK: `vscode.scene`, `vscode.snapshot`, built-in
 * workbench regions, composable Copilot Chat helpers, and split-pane Monaco
 * code observers. Stage lifecycle is managed natively by `cut-studio stage`.
 *
 * @packageDocumentation
 * @category Packages
 */
export * from './extensions.ts';
export * from './workbench.ts';
export * from '../capture/monaco.ts';
export * from './stage.ts';
export * from './chat.ts';
export * from './regions.ts';
export * from './copilot.ts';
export {
  baseChatFixtureSchema,
  baseVscodeFixtureSchema,
  expectedWindowTitle,
  type BaseChatFixture,
  type BaseVscodeFixture,
  type VscodeSceneDefinition,
  type VscodeSceneMetadataContext,
  type VscodeSceneRunOverrides,
  type VscodeSnapshotDefinition,
  type VscodeSnapshotRunOverrides,
} from './scene.ts';
export * from './api.ts';
