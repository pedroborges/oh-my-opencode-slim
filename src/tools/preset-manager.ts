import type { PluginInput } from '@opencode-ai/plugin';
import type {
  AgentOverrideConfig,
  ModelEntry,
  PluginConfig,
  Preset,
} from '../config';
import { AGENT_ALIASES } from '../config/constants';
import { readTuiSnapshot, recordTuiAgentModels } from '../tui-state';
import { createInternalAgentTextPart } from '../utils';

const COMMAND_NAME = 'preset';

/**
 * Creates a preset manager for the /preset slash command.
 *
 * Persists the active preset and resolved agent models to tui-state.json,
 * which serves as the single source of truth. The TUI sidebar polls this
 * file every second, and the chat.message hook reads it to override
 * in-flight model/variant.
 *
 * client.config.update() is deferred via setImmediate to avoid
 * UnknownError (#438) — writing config.json triggers Instance.dispose()
 * synchronously, which kills the in-flight command processing.
 */
export function createPresetManager(ctx: PluginInput, config: PluginConfig) {
  // Sync from persisted state in case of plugin re-init.
  const snapshot = readTuiSnapshot();
  let activePreset: string | null =
    snapshot.activePreset ?? config.preset ?? null;

  // Guard against rapid re-entry (user typing /preset twice before
  // setImmediate fires).
  let pendingImmediateHandle: ReturnType<typeof setImmediate> | null = null;

  /**
   * Handle the /preset command from command.execute.before hook.
   *
   * - No arguments: list available presets
   * - With argument: switch to the named preset
   */
  async function handleCommandExecuteBefore(
    input: {
      command: string;
      sessionID: string;
      arguments: string;
    },
    output: { parts: Array<{ type: string; text?: string }> },
  ): Promise<void> {
    if (input.command !== COMMAND_NAME) {
      return;
    }

    // Clear the template so OpenCode doesn't send it to the LLM
    output.parts.length = 0;

    const arg = input.arguments.trim();
    const presets = config.presets ?? {};

    if (!arg) {
      output.parts.push(createInternalAgentTextPart(formatPresetList(presets)));
      return;
    }

    if (/\s/.test(arg)) {
      const suggestion = arg.split(/\s+/)[0];
      output.parts.push(
        createInternalAgentTextPart(
          `Preset names cannot contain spaces. Did you mean: /preset ${suggestion}?`,
        ),
      );
      return;
    }

    await switchPreset(arg, presets, output);
  }

  /**
   * Register the /preset command in the OpenCode config.
   */
  function registerCommand(opencodeConfig: Record<string, unknown>): void {
    const configCommand = opencodeConfig.command as
      | Record<string, unknown>
      | undefined;
    if (!configCommand?.[COMMAND_NAME]) {
      if (!opencodeConfig.command) {
        opencodeConfig.command = {};
      }
      (opencodeConfig.command as Record<string, unknown>)[COMMAND_NAME] = {
        template: 'List available presets and switch between them',
        description:
          'Switch agent presets at runtime (e.g., /preset cheap, /preset powerful)',
      };
    }
  }

  /**
   * Switch to the given preset name.
   *
   * 1. Writes resolved agent models + variant + activePreset to tui-state.json
   *    synchronously so the sidebar and subsequent /preset listing update.
   * 2. Sends success message to the TUI.
   * 3. Defers client.config.update() via setImmediate to avoid disposing
   *    the instance mid-command (#438).
   */
  async function switchPreset(
    presetName: string,
    presets: Record<string, Preset>,
    output: { parts: Array<{ type: string; text?: string }> },
  ): Promise<void> {
    const preset = presets[presetName];
    if (!preset) {
      const available = Object.keys(presets);
      const hint =
        available.length > 0
          ? `Available presets: ${available.join(', ')}`
          : 'No presets configured. Define presets in oh-my-opencode-slim.jsonc.';
      output.parts.push(
        createInternalAgentTextPart(
          `Preset "${presetName}" not found. ${hint}`,
        ),
      );
      return;
    }

    // Build agent config overrides for SDK config.update()
    const agentUpdates: Record<
      string,
      {
        model?: string;
        temperature?: number;
        variant?: string;
        options?: Record<string, unknown>;
      }
    > = {};
    const agentModels: Record<string, string> = {};
    const agentVariants: Record<string, string> = {};

    for (const [agentName, override] of Object.entries(preset)) {
      const resolvedName = AGENT_ALIASES[agentName] ?? agentName;
      const agentConfig = mapOverrideToAgentConfig(override);
      if (Object.keys(agentConfig).length > 0) {
        agentUpdates[resolvedName] = agentConfig;
      }
      if (typeof agentConfig.model === 'string') {
        agentModels[resolvedName] = agentConfig.model;
      }
      if (typeof agentConfig.variant === 'string') {
        agentVariants[resolvedName] = agentConfig.variant;
      }
    }

    // Build reset updates for agents in the old preset but not the new one.
    const currentPreset = activePreset;
    const resetUpdates: Record<
      string,
      { model?: string; temperature?: number; variant?: string; options?: Record<string, unknown> }
    > = {};
    if (currentPreset && config.presets?.[currentPreset]) {
      const oldPreset = config.presets[currentPreset];
      for (const rawName of Object.keys(oldPreset)) {
        const resolvedOld = AGENT_ALIASES[rawName] ?? rawName;
        if (resolvedOld in agentUpdates) continue;
        const baseline = config.agents?.[resolvedOld];
        if (baseline) {
          resetUpdates[resolvedOld] = mapOverrideToAgentConfig(baseline);
        }
      }
    }

    const hasAgentUpdates = Object.keys(agentUpdates).length > 0;
    const allUpdates = { ...resetUpdates, ...agentUpdates };
    if (!hasAgentUpdates) {
      output.parts.push(
        createInternalAgentTextPart(
          `Preset "${presetName}" is empty (no agent overrides defined).`,
        ),
      );
      return;
    }

    // Merge reset models into agentModels so the sidebar shows baseline
    // models for agents that the new preset doesn't touch.
    for (const [name, cfg] of Object.entries(resetUpdates)) {
      if (typeof cfg.model === 'string' && !(name in agentModels)) {
        agentModels[name] = cfg.model;
      }
    }

    // Persist synchronously so sidebar + subsequent /preset reflect the switch.
    const previousSnapshot = readTuiSnapshot();
    recordTuiAgentModels({
      agentModels: { ...previousSnapshot.agentModels, ...agentModels },
      agentVariants: { ...previousSnapshot.agentVariants, ...agentVariants },
      activePreset: presetName,
    });
    activePreset = presetName;

    // Build success message
    const summaryParts: string[] = [];
    for (const [name, cfg] of Object.entries(agentUpdates)) {
      const parts: string[] = [name];
      if (cfg.model) parts.push(`model: ${cfg.model}`);
      if (cfg.variant) parts.push(`variant: ${cfg.variant}`);
      if (cfg.temperature !== undefined) parts.push(`temp: ${cfg.temperature}`);
      if (cfg.options) parts.push('options: yes');
      summaryParts.push(parts.join(' → '));
    }
    if (Object.keys(resetUpdates).length > 0) {
      summaryParts.push(
        `Reset to baseline: ${Object.keys(resetUpdates).join(', ')}`,
      );
    }

    output.parts.push(
      createInternalAgentTextPart(
        `Switched to preset "${presetName}":\n${summaryParts.join('\n')}`,
      ),
    );

    // Defer config.update to avoid disposing the instance mid-command (#438).
    if (pendingImmediateHandle !== null) {
      clearImmediate(pendingImmediateHandle);
    }
    pendingImmediateHandle = setImmediate(() => {
      pendingImmediateHandle = null;
      ctx.client.config
        .update({ body: { agent: allUpdates } })
        .catch((err) => {
          // Roll back tui-state.json on failure
          recordTuiAgentModels({
            agentModels: previousSnapshot.agentModels,
            agentVariants: previousSnapshot.agentVariants,
            activePreset: previousSnapshot.activePreset,
          });
          activePreset = previousSnapshot.activePreset;
          console.warn(
            `[oh-my-opencode-slim] Preset switch "${presetName}" config update failed: ${String(err)}`,
          );
        });
    });
  }

  /**
   * Map an AgentOverrideConfig (from plugin config) to the subset of
   * SDK AgentConfig fields that client.config.update() can apply at runtime.
   */
  function mapOverrideToAgentConfig(override: AgentOverrideConfig): {
    model?: string;
    temperature?: number;
    variant?: string;
    options?: Record<string, unknown>;
  } {
    const agentConfig: {
      model?: string;
      temperature?: number;
      variant?: string;
      options?: Record<string, unknown>;
    } = {};

    if (typeof override.model === 'string') {
      agentConfig.model = override.model;
    } else if (Array.isArray(override.model) && override.model.length > 0) {
      const first = override.model[0];
      agentConfig.model = typeof first === 'string' ? first : first.id;
      if (typeof first !== 'string' && first.variant) {
        agentConfig.variant = first.variant;
      }
    }

    if (typeof override.temperature === 'number') {
      agentConfig.temperature = override.temperature;
    }

    if (typeof override.variant === 'string') {
      agentConfig.variant = override.variant;
    }

    if (
      override.options &&
      typeof override.options === 'object' &&
      !Array.isArray(override.options)
    ) {
      agentConfig.options = override.options;
    }

    return agentConfig;
  }

  /**
   * Format the list of available presets with the active one highlighted.
   */
  function formatPresetList(presets: Record<string, Preset>): string {
    const names = Object.keys(presets);
    if (names.length === 0) {
      return 'No presets configured. Define presets in oh-my-opencode-slim.jsonc under the "presets" field.';
    }

    const lines = ['Available presets:'];
    for (const name of names) {
      const marker = name === activePreset ? ' ← active' : '';
      const preset = presets[name];
      const agentNames = Object.keys(preset);
      const models = agentNames
        .map((a) => {
          const cfg = preset[a];
          const modelStr =
            typeof cfg.model === 'string'
              ? cfg.model
              : Array.isArray(cfg.model) && cfg.model.length > 0
                ? resolveFirstModel(cfg.model)
                : undefined;
          return modelStr ? `    ${a} → ${modelStr}` : `    ${a}`;
        })
        .join('\n');
      lines.push(`  ${name}${marker}`);
      lines.push(models);
    }
    lines.push('\nUsage: /preset <name> to switch.');

    return lines.join('\n');
  }

  function resolveFirstModel(
    models: Array<string | ModelEntry>,
  ): string | undefined {
    if (models.length === 0) return undefined;
    const first = models[0];
    return typeof first === 'string' ? first : first.id;
  }

  return {
    handleCommandExecuteBefore,
    registerCommand,
  };
}

export type PresetManager = ReturnType<typeof createPresetManager>;
