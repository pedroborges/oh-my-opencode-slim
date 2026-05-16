/**
 * Shim: delegates to tui-state.json instead of module-level state.
 *
 * Exists solely for backward compatibility with test files that import
 * from '../config/runtime-preset'. The real preset state lives in
 * tui-state.json (written by preset-manager.ts, read by loader.ts,
 * chat.message hook, and TUI sidebar).
 */
import { readTuiSnapshot, recordTuiAgentModels } from '../tui-state';

export function getActiveRuntimePreset(): string | null {
  return readTuiSnapshot().activePreset;
}

export function setActiveRuntimePreset(name: string | null): void {
  const snapshot = readTuiSnapshot();
  recordTuiAgentModels({
    agentModels: snapshot.agentModels,
    agentVariants: snapshot.agentVariants,
    activePreset: name,
  });
}

export function getPreviousRuntimePreset(): string | null {
  return null;
}

export function setActiveRuntimePresetWithPrevious(
  name: string | null,
): void {
  setActiveRuntimePreset(name);
}

export function rollbackRuntimePreset(previous: string | null): void {
  setActiveRuntimePreset(previous);
}
