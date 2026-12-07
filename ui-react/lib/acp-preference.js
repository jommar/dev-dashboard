// Shared ACP agent/command preference stored in localStorage across AI workflow surfaces.
export const ACP_STORAGE_KEY = 'dev-dashboard.claude-dialog.acp-agent';

export const DEFAULT_ACP_PREFERENCE = Object.freeze({
  agent: 'claude',
  command: 'claude-agent-acp',
  label: 'Claude Code',
});

export const ACP_PRESETS = Object.freeze([
  { id: 'claude', label: 'Claude Code', defaultCommand: 'claude-agent-acp' },
  { id: 'codex', label: 'Codex', defaultCommand: 'codex-acp' },
  { id: 'opencode', label: 'OpenCode', defaultCommand: 'opencode acp' },
  { id: 'antigravity', label: 'Antigravity', defaultCommand: 'agy acp' },
]);

export function labelForAcpAgent(agentId, presets = ACP_PRESETS) {
  if (agentId === 'custom') return 'Custom command';
  return presets.find((item) => item.id === agentId)?.label ?? agentId;
}

export function matchAcpPresetByCommand(command, presets = ACP_PRESETS) {
  const trimmed = String(command ?? '').trim();
  if (!trimmed) return null;
  return presets.find((preset) => preset.defaultCommand === trimmed) ?? null;
}

export function getAcpPreference() {
  try {
    const raw = localStorage.getItem(ACP_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const agent = typeof parsed.agent === 'string' ? parsed.agent : '';
        const command = typeof parsed.command === 'string' ? parsed.command : '';
        if (agent === 'custom' && command.trim()) {
          return { agent: 'custom', command, label: 'Custom command' };
        }
        const preset = ACP_PRESETS.find((item) => item.id === agent);
        if (preset) {
          return {
            agent: preset.id,
            command: command.trim() ? command : preset.defaultCommand,
            label: preset.label,
          };
        }
      }
    }
  } catch {
    /* Storage may be unavailable or malformed; fall back to the Claude Code default. */
  }
  return DEFAULT_ACP_PREFERENCE;
}

export function setAcpPreference({ agent, command }) {
  try {
    localStorage.setItem(ACP_STORAGE_KEY, JSON.stringify({ agent, command }));
  } catch {
    /* Ignore storage failures in private browsing or locked-down contexts. */
  }
}

export function acpOverrideOptions(pref) {
  const command = typeof pref?.command === 'string' ? pref.command.trim() : '';
  if (!command) return {};
  if (pref?.agent === DEFAULT_ACP_PREFERENCE.agent && command === DEFAULT_ACP_PREFERENCE.command) {
    return {};
  }
  return { agent: pref.agent, command };
}
