// acp-agents.mjs — ACP preset registry, safe command tokenizer, binary resolution, and availability check.

import fsDefault from 'node:fs';
import path from 'node:path';
import { DASHBOARD_DIR } from './config.mjs';

export const DEFAULT_ACP_AGENT_ID = 'claude';

const MAX_COMMAND_LENGTH = 512;
const SHELL_META_RE = /[;|&`<>]|\$\(|\$\{/;

function invalidAgent(reason) {
  return Object.assign(new Error('Invalid ACP agent configuration.'), {
    code: 'INVALID_AGENT',
    status: 400,
    errors: [reason],
  });
}

function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isExecutableFile(filePath, fsModule = fsDefault) {
  try {
    if (!fsModule.statSync(filePath).isFile()) return false;
    fsModule.accessSync(filePath, fsModule.constants?.X_OK ?? 1);
    return true;
  } catch {
    return false;
  }
}

function isExecutableOnPath(bin, { fs = fsDefault, env = process.env } = {}) {
  if (typeof bin !== 'string' || !bin) return false;
  if (bin.includes('/') || bin.includes('\\')) {
    return isExecutableFile(bin, fs);
  }
  const pathEnv = typeof env.PATH === 'string' ? env.PATH : '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    if (isExecutableFile(path.join(dir, bin), fs)) return true;
  }
  return false;
}

function resolveLocalBin(binName, fsModule = fsDefault, dashboardDir = DASHBOARD_DIR) {
  const candidate = path.join(dashboardDir, 'node_modules', '.bin', binName);
  return isExecutableFile(candidate, fsModule) ? candidate : null;
}

function resolveClaudeAcpBin(
  fsModule = fsDefault,
  dashboardDir = DASHBOARD_DIR,
  env = process.env,
) {
  return (
    env.CLAUDE_ACP_BIN ||
    resolveLocalBin('claude-agent-acp', fsModule, dashboardDir) ||
    'claude-agent-acp'
  );
}

export const ACP_PRESETS = Object.freeze({
  claude: Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    defaultCommand: 'claude-agent-acp',
    binName: 'claude-agent-acp',
    resolve: ({ fs = fsDefault, dashboardDir = DASHBOARD_DIR, env = process.env } = {}) => ({
      command: resolveClaudeAcpBin(fs, dashboardDir, env),
      args: [],
    }),
  }),
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex',
    defaultCommand: 'codex-acp',
    binName: 'codex-acp',
    resolve: ({ fs = fsDefault, dashboardDir = DASHBOARD_DIR, env = process.env } = {}) => ({
      command: env.CODEX_ACP_BIN || resolveLocalBin('codex-acp', fs, dashboardDir) || 'codex-acp',
      args: [],
    }),
  }),
  opencode: Object.freeze({
    id: 'opencode',
    label: 'OpenCode',
    defaultCommand: 'opencode acp',
    binName: 'opencode',
    resolve: ({ env = process.env } = {}) => ({
      command: env.OPENCODE_BIN || 'opencode',
      args: ['acp'],
    }),
  }),
  antigravity: Object.freeze({
    id: 'antigravity',
    label: 'Antigravity',
    defaultCommand: 'agy acp',
    binName: 'agy',
    resolve: ({ env = process.env } = {}) => ({
      command: env.ANTIGRAVITY_BIN || 'agy',
      args: ['acp'],
    }),
  }),
});

export function parseAcpCommand(commandStr) {
  if (typeof commandStr !== 'string') {
    throw invalidAgent('invalid_agent_command');
  }
  const displayCommand = commandStr.trim();
  if (!displayCommand || commandStr.length > MAX_COMMAND_LENGTH) {
    throw invalidAgent('invalid_agent_command');
  }
  if (hasControlChar(commandStr) || SHELL_META_RE.test(commandStr)) {
    throw invalidAgent('invalid_agent_command');
  }

  const tokens = [];
  let current = '';
  let hasToken = false;
  let quote = null;

  for (let i = 0; i < commandStr.length; i += 1) {
    const ch = commandStr[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\') {
        if (i + 1 >= commandStr.length) {
          throw invalidAgent('invalid_agent_command');
        }
        const next = commandStr[i + 1];
        if (next === '"' || next === '\\') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (ch === '\\') {
      if (i + 1 >= commandStr.length) {
        throw invalidAgent('invalid_agent_command');
      }
      i += 1;
      current += commandStr[i];
      hasToken = true;
    } else {
      current += ch;
      hasToken = true;
    }
  }

  if (quote !== null) {
    throw invalidAgent('invalid_agent_command');
  }
  if (hasToken) {
    tokens.push(current);
  }
  if (tokens.length === 0 || !tokens[0]) {
    throw invalidAgent('invalid_agent_command');
  }

  return {
    command: tokens[0],
    args: tokens.slice(1),
    displayCommand,
  };
}

export function resolveAcpAgent(
  { agent, command } = {},
  { fs = fsDefault, dashboardDir = DASHBOARD_DIR, env = process.env } = {},
) {
  if (agent !== undefined) {
    if (typeof agent !== 'string' || (agent !== 'custom' && !Object.hasOwn(ACP_PRESETS, agent))) {
      throw invalidAgent('invalid_agent');
    }
  }
  if (command !== undefined && typeof command !== 'string') {
    throw invalidAgent('invalid_agent_command');
  }

  if (command !== undefined) {
    const parsed = parseAcpCommand(command);
    const trimmed = parsed.displayCommand;
    const matchedPreset =
      Object.values(ACP_PRESETS).find((preset) => preset.defaultCommand === trimmed) ?? null;

    let resolvedCommand = parsed.command;
    if (matchedPreset) {
      resolvedCommand = matchedPreset.resolve({ fs, dashboardDir, env }).command;
    } else if (!parsed.command.includes('/') && !parsed.command.includes('\\')) {
      if (parsed.command === 'claude-agent-acp') {
        resolvedCommand = ACP_PRESETS.claude.resolve({ fs, dashboardDir, env }).command;
      } else if (parsed.command === 'codex-acp') {
        resolvedCommand = ACP_PRESETS.codex.resolve({ fs, dashboardDir, env }).command;
      }
    }

    return {
      agent: matchedPreset?.id ?? agent ?? 'custom',
      label: matchedPreset?.label ?? 'Custom',
      command: resolvedCommand,
      args: parsed.args,
      displayCommand: parsed.displayCommand,
    };
  }

  const targetId = agent ?? DEFAULT_ACP_AGENT_ID;
  if (targetId === 'custom') {
    throw invalidAgent('invalid_agent_command');
  }
  const preset = ACP_PRESETS[targetId];
  const resolved = preset.resolve({ fs, dashboardDir, env });
  return {
    agent: preset.id,
    label: preset.label,
    command: resolved.command,
    args: resolved.args,
    displayCommand: preset.defaultCommand,
  };
}

export function listAcpAgents({
  fs = fsDefault,
  dashboardDir = DASHBOARD_DIR,
  env = process.env,
} = {}) {
  const agents = Object.values(ACP_PRESETS).map((preset) => {
    const resolved = preset.resolve({ fs, dashboardDir, env });
    return {
      id: preset.id,
      label: preset.label,
      defaultCommand: preset.defaultCommand,
      available: isExecutableOnPath(resolved.command, { fs, env }),
    };
  });
  return {
    defaultAgent: DEFAULT_ACP_AGENT_ID,
    agents,
  };
}
