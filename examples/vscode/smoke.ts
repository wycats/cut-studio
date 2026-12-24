import { workbenchSmokeScene } from '../../src/vscode/index.ts';

/**
 * Generic VS Code workbench smoke scene (open Quick Input, filter a built-in
 * command, and dismiss it) against an already-open isolated stage.
 *
 * Run with:
 *   cut-studio stage open default <workspace> --config examples/vscode/cut-studio.toml
 *   cut-studio record workbench-smoke --config examples/vscode/cut-studio.toml
 *   cut-studio stage close default --config examples/vscode/cut-studio.toml
 */
export default workbenchSmokeScene();
