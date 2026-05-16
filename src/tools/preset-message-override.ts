import { AGENT_ALIASES } from '../config/constants';
import { readTuiSnapshot } from '../tui-state';

/**
 * Apply the active runtime preset's model + variant to an in-flight chat
 * message.
 *
 * Reads resolved agent models from `tui-state.json` (populated by the
 * preset manager and boot init) instead of re-parsing the preset config.
 * This eliminates ~80 lines of model-resolution helpers.
 *
 * Technique adapted from `code-yeongyu/oh-my-openagent`'s
 * `ultrawork-model-override`. See
 * https://github.com/alvinunreal/oh-my-opencode-slim/issues/438 for context.
 *
 * No-op when:
 *   - No runtime preset is active (snapshot.activePreset is null).
 *   - The agent has no model entry in the snapshot.
 *   - The current message already matches the target model + variant.
 */
export function applyPresetVariantOverride(
  agentName: string | undefined,
  output: { message?: Record<string, unknown> } | undefined,
): void {
  if (!output?.message) return;

  const snapshot = readTuiSnapshot();
  if (!snapshot.activePreset) return;

  const rawAgent =
    agentName ??
    (typeof output.message.agent === 'string'
      ? (output.message.agent as string)
      : undefined);
  if (!rawAgent) return;

  const resolvedAgent = AGENT_ALIASES[rawAgent] ?? rawAgent;
  const modelStr = snapshot.agentModels[resolvedAgent];
  if (!modelStr) return;

  const targetVariant = snapshot.agentVariants?.[resolvedAgent];

  // Parse "providerID/modelID" string
  const slash = modelStr.indexOf('/');
  if (slash === -1) return;
  const targetProvider = modelStr.slice(0, slash);
  const targetModel = modelStr.slice(slash + 1);

  // Check if already matching
  const currentModel =
    typeof output.message.model === 'object' && output.message.model !== null
      ? (output.message.model as Record<string, unknown>)
      : undefined;
  const currentVariant =
    currentModel && typeof currentModel.variant === 'string'
      ? (currentModel.variant as string)
      : typeof output.message.variant === 'string'
        ? (output.message.variant as string)
        : undefined;

  if (
    currentModel?.providerID === targetProvider &&
    currentModel?.modelID === targetModel &&
    (!targetVariant || currentVariant === targetVariant)
  ) {
    return;
  }

  // Apply override
  if (currentModel) {
    currentModel.providerID = targetProvider;
    currentModel.modelID = targetModel;
    if (targetVariant) currentModel.variant = targetVariant;
  } else {
    output.message.model = {
      providerID: targetProvider,
      modelID: targetModel,
      ...(targetVariant ? { variant: targetVariant } : {}),
    };
  }
  if (targetVariant) {
    output.message.variant = targetVariant;
    output.message.thinking = targetVariant;
  }
}
