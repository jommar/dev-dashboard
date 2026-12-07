#!/usr/bin/env node
// acp-mock-agent.mjs — real stdio NDJSON ACP agent fixture for automated tests.

import fs from 'node:fs';
import { createInterface } from 'node:readline';

if (!process.argv.includes('--stdio')) {
  process.exit(0);
}

function parseArgs(argv) {
  const opts = {
    agentName: 'mock-acp',
    capabilities: 'resume,load',
    failResume: false,
    replayText: '',
    permission: false,
    permissionTool: 'Write file',
    permissionKind: '',
    permissionPath: '',
    concurrentPermissions: false,
    cancelPermission: false,
    commands: false,
    commandsOnResume: false,
    subagent: false,
    toolCall: false,
    unknownMethod: false,
    rpcError: false,
    prematureClose: false,
    hang: false,
    ignoreSigterm: false,
    ignoreCancel: false,
    signalLog: '',
    oversizeLine: false,
    nonJson: false,
    repeatLen: 0,
    stderrBytes: 0,
    stderrPromptLeak: false,
    delayMs: 0,
    replyPrefix: '',
    sessionId: 'mock-session-1',
  };

  for (const arg of argv) {
    if (arg.startsWith('--agent-name=')) opts.agentName = arg.slice('--agent-name='.length);
    else if (arg.startsWith('--capabilities='))
      opts.capabilities = arg.slice('--capabilities='.length);
    else if (arg === '--fail-resume') opts.failResume = true;
    else if (arg.startsWith('--replay-text=')) opts.replayText = arg.slice('--replay-text='.length);
    else if (arg === '--permission') opts.permission = true;
    else if (arg.startsWith('--permission-tool=')) {
      opts.permission = true;
      opts.permissionTool = arg.slice('--permission-tool='.length);
    } else if (arg.startsWith('--permission-kind=')) {
      opts.permissionKind = arg.slice('--permission-kind='.length);
    } else if (arg.startsWith('--permission-path=')) {
      opts.permissionPath = arg.slice('--permission-path='.length);
    } else if (arg === '--concurrent-permissions') opts.concurrentPermissions = true;
    else if (arg === '--cancel-permission') opts.cancelPermission = true;
    else if (arg === '--commands') opts.commands = true;
    else if (arg === '--commands-on-resume') opts.commandsOnResume = true;
    else if (arg === '--subagent') opts.subagent = true;
    else if (arg === '--tool-call') opts.toolCall = true;
    else if (arg === '--unknown-method') opts.unknownMethod = true;
    else if (arg === '--rpc-error') opts.rpcError = true;
    else if (arg === '--premature-close') opts.prematureClose = true;
    else if (arg === '--hang') opts.hang = true;
    else if (arg === '--ignore-sigterm') opts.ignoreSigterm = true;
    else if (arg === '--ignore-cancel') opts.ignoreCancel = true;
    else if (arg.startsWith('--signal-log=')) opts.signalLog = arg.slice('--signal-log='.length);
    else if (arg === '--oversize-line') opts.oversizeLine = true;
    else if (arg === '--non-json') opts.nonJson = true;
    else if (arg.startsWith('--repeat-len='))
      opts.repeatLen = Number(arg.slice('--repeat-len='.length));
    else if (arg.startsWith('--stderr-bytes='))
      opts.stderrBytes = Number(arg.slice('--stderr-bytes='.length));
    else if (arg === '--stderr-prompt-leak') opts.stderrPromptLeak = true;
    else if (arg.startsWith('--delay-ms=')) opts.delayMs = Number(arg.slice('--delay-ms='.length));
    else if (arg.startsWith('--reply-prefix='))
      opts.replyPrefix = arg.slice('--reply-prefix='.length);
    else if (arg.startsWith('--session-id=')) opts.sessionId = arg.slice('--session-id='.length);
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

function recordEvent(event) {
  if (!opts.signalLog) return;
  fs.appendFileSync(opts.signalLog, `${JSON.stringify(event)}\n`);
}

if (opts.ignoreSigterm) {
  process.on('SIGTERM', () => {
    recordEvent({ type: 'SIGTERM_IGNORED' });
  });
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

let nextAgentReqId = 1;
const pendingAgentRequests = new Map();

function askClient(method, params) {
  const id = `agent-req-${nextAgentReqId++}`;
  return new Promise((resolve) => {
    pendingAgentRequests.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function sendAvailableCommands(sessionId) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'review', description: 'Review changes', input: { hint: '<target>' } },
          { name: 'compact', description: 'Compact conversation', input: null },
          { name: 'bad cmd', description: 'Should be filtered' },
          { name: 'review', description: 'Duplicate should be ignored' },
        ],
      },
    },
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (Object.hasOwn(msg, 'id') && !msg.method) {
    const resolver = pendingAgentRequests.get(msg.id);
    if (resolver) {
      pendingAgentRequests.delete(msg.id);
      resolver(msg);
    }
    return;
  }

  if (msg.method === 'initialize') {
    const leakedSecrets = ['GH_TOKEN', 'GITHUB_TOKEN', 'JIRA_API_TOKEN', 'JIRA_TOKEN'].filter(
      (name) => Object.hasOwn(process.env, name),
    );
    recordEvent({ type: 'initialize', leakedSecrets, envKeys: Object.keys(process.env) });
    const caps = {};
    const capList = opts.capabilities.split(',').filter(Boolean);
    if (capList.includes('resume')) {
      caps.sessionCapabilities = { resume: {} };
    }
    if (capList.includes('load')) {
      caps.loadSession = true;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: opts.agentName, version: '1.0.0' },
        agentCapabilities: caps,
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    recordEvent({ type: 'session/new', params: msg.params });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: opts.sessionId },
    });
    return;
  }

  if (msg.method === 'session/resume') {
    recordEvent({ type: 'session/resume', params: msg.params });
    if (opts.failResume) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32001, message: 'Resume unsupported for this session' },
      });
      return;
    }
    if (opts.commandsOnResume) {
      sendAvailableCommands(msg.params.sessionId);
    }
    if (opts.replayText) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: opts.replayText },
          },
        },
      });
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: msg.params.sessionId },
    });
    return;
  }

  if (msg.method === 'session/load') {
    recordEvent({ type: 'session/load', params: msg.params });
    if (opts.commandsOnResume) {
      sendAvailableCommands(msg.params.sessionId);
    }
    if (opts.replayText) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: opts.replayText },
          },
        },
      });
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: msg.params.sessionId },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    recordEvent({ type: 'session/cancel', params: msg.params });
    if (!opts.ignoreCancel) {
      process.exit(0);
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    const promptText = msg.params?.prompt?.[0]?.text ?? '';
    recordEvent({ type: 'session/prompt', sessionId: msg.params?.sessionId });

    if (opts.stderrBytes > 0) {
      process.stderr.write('E'.repeat(opts.stderrBytes));
    }
    if (opts.stderrPromptLeak) {
      process.stderr.write(`agent stderr failed for prompt: ${promptText}\n`);
    }

    if (opts.prematureClose) {
      process.exit(1);
    }

    if (opts.rpcError) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: `RPC failed on prompt: ${promptText}` },
      });
      return;
    }

    if (opts.hang) {
      return;
    }

    if (opts.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, opts.delayMs));
    }

    if (opts.nonJson) {
      process.stdout.write('\n   \nnot-json-diagnostic-line\n');
    }

    if (opts.oversizeLine) {
      process.stdout.write(`${'X'.repeat(8 * 1024 * 1024 + 32)}\n`);
    }

    const extraParts = [];
    if (opts.commands) {
      sendAvailableCommands(msg.params.sessionId);
    }

    if (opts.cancelPermission) {
      const id = `agent-req-${nextAgentReqId++}`;
      send({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: 'tool-cancel-1', title: 'Cancelled tool', kind: 'execute' },
          options: [
            { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'reject-1', kind: 'reject_once', name: 'Reject once' },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      send({
        jsonrpc: '2.0',
        method: '$/cancel_request',
        params: { requestId: id },
      });
      extraParts.push('permCancelled=true');
    }

    if (opts.concurrentPermissions) {
      const [resp1, resp2] = await Promise.all([
        askClient('session/request_permission', {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: 'tool-conc-1', title: 'First Bash', kind: 'execute' },
          options: [
            { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'reject-1', kind: 'reject_once', name: 'Reject once' },
          ],
        }),
        askClient('session/request_permission', {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: 'tool-conc-2', title: 'Second Edit', kind: 'edit' },
          options: [
            { optionId: 'allow-2', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'reject-2', kind: 'reject_once', name: 'Reject once' },
          ],
        }),
      ]);
      recordEvent({ type: 'concurrent_permission_replies', replies: [resp1, resp2] });
      extraParts.push(
        `conc=${resp1.result?.outcome?.optionId ?? resp1.result?.outcome?.outcome}+${resp2.result?.outcome?.optionId ?? resp2.result?.outcome?.outcome}`,
      );
    }

    if (opts.permission) {
      const toolCall = {
        title: opts.permissionTool,
        ...(opts.permissionKind && { kind: opts.permissionKind }),
        ...(opts.permissionPath && {
          rawInput: { file_path: opts.permissionPath },
          locations: [{ path: opts.permissionPath }],
        }),
      };
      const permResp = await askClient('session/request_permission', {
        sessionId: msg.params.sessionId,
        toolCall,
        options: [
          { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'reject-1', kind: 'reject_once', name: 'Reject once' },
        ],
      });
      recordEvent({ type: 'permission_reply', reply: permResp });
      extraParts.push(
        `perm=${permResp.result?.outcome?.optionId ?? permResp.result?.outcome?.outcome}`,
      );
    }

    if (opts.subagent) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-parent-1',
            title: 'Agent',
            kind: 'other',
            rawInput: { prompt: 'inspect files' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Subagent working... ' },
            _meta: { claudeCode: { parentToolUseId: 'tool-parent-1' } },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-child-1',
            title: 'Read',
            kind: 'read',
            rawInput: { file_path: 'src/app.js' },
            _meta: { claudeCode: { parentToolUseId: 'tool-parent-1', toolName: 'Read' } },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-child-1',
            status: 'completed',
            content: [{ type: 'text', text: 'child output' }],
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'child-ses-99',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Child session text' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Subagent done.' },
            _meta: { claudeCode: { parentToolUseId: 'tool-parent-1' } },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-parent-1',
            status: 'completed',
            content: [{ type: 'text', text: 'subagent summary' }],
          },
        },
      });
    }

    if (opts.toolCall) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-1',
            title: 'Read',
            kind: 'read',
            rawInput: { file_path: 'README.md' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-1',
            status: 'completed',
            content: [{ type: 'text', text: 'mock file output' }],
          },
        },
      });
    }

    if (opts.unknownMethod) {
      const unknownResp = await askClient('agent/unsupported_probe', { ping: true });
      recordEvent({ type: 'unknown_method_reply', reply: unknownResp });
      extraParts.push(`unknownErr=${unknownResp.error?.code}`);
    }

    const replyText =
      opts.repeatLen > 0
        ? 'A'.repeat(opts.repeatLen)
        : `${opts.replyPrefix}[${opts.agentName}] ${promptText}${extraParts.length ? ` (${extraParts.join(',')})` : ''}`;

    const mid = Math.ceil(replyText.length / 2);
    const chunks =
      opts.repeatLen > 0
        ? [replyText.slice(0, mid), replyText.slice(mid)]
        : [replyText.slice(0, mid), replyText.slice(mid)];
    for (const text of chunks) {
      if (!text) continue;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          },
        },
      });
    }

    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    });
  }
});
