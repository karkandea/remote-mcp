import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { AgentError, toResult } from './errors.js';
import type { RelayChannel } from './relay-channel.js';
import { WINDOWS_TOOLS, WINDOWS_WRITE_TOOLS } from './windows-device.js';
import { auditVpsStorage, vpsHostStatus, listVpsIterations, recordVpsIteration } from './vps-storage.js';
import { callRootHelper, type RootOperation } from './root-helper.js';

/** Mac tool requests cross the agent channel; VPS inventory is read locally by the relay. */
export function createProxyServer(channel: RelayChannel, storageAudit: () => Promise<unknown> = auditVpsStorage,
  rootHelperSocket?: string, windows?: RelayChannel, secondaryMac?: RelayChannel): McpServer {
  const server = new McpServer({ name: 'remote-mcp-relay', version: '0.1.0-alpha.1' });
  const auth = { _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mcp:tools'] }] } };
  if (windows) {
    const descriptions = {
      fs_list: 'List entries inside the approved Windows folder',
      fs_read: 'Read a bounded UTF-8 file inside the approved Windows folder',
      fs_stat: 'Inspect file or directory metadata inside the approved Windows folder',
      fs_search: 'Search for literal text inside the approved Windows folder',
      fs_create: 'Create a small UTF-8 file in the approved Windows folder without overwriting an existing file',
      fs_apply_patch: 'Replace one occurrence in a UTF-8 file in the approved Windows folder, using the SHA-256 from windows_fs_read',
      fs_delete: 'Permanently delete a small UTF-8 file in the approved Windows folder, using the SHA-256 from windows_fs_read',
      package_catalog: 'List locally approved Windows Package Manager package IDs',
      package_query: 'Look up an approved package or installed version. Poll windows_package_job for the result',
      package_install: 'Install a locally approved WinGet package without upgrading an installed copy. Poll windows_package_job for the result',
      package_job: 'Read status and output from a Windows Package Manager job',
      device_status: 'Show connected Windows device status and its approved folder',
      device_disconnect: 'Revoke access until the Windows owner resumes locally',
    };
    for (const name of Object.keys(WINDOWS_TOOLS) as Array<keyof typeof WINDOWS_TOOLS>) {
      server.registerTool(`windows_${name}`, { ...auth, description: descriptions[name],
        annotations: { readOnlyHint: name !== 'device_disconnect' && name !== 'package_install' &&
          !Object.hasOwn(WINDOWS_WRITE_TOOLS, name), destructiveHint: name === 'fs_apply_patch' || name === 'fs_delete',
          openWorldHint: name === 'package_install' || name === 'package_query' },
        inputSchema: WINDOWS_TOOLS[name] },
      (args: Record<string, unknown>) => windows.call(name, args, true));
    }
  }
  server.registerTool('vps_storage_audit', { ...auth,
    description: 'Read-only disk-space inventory on the always-on Linux VPS relay: fixed directories, Docker summary and journal usage. No delete or arbitrary commands.',
    annotations: { readOnlyHint: true }, inputSchema: z.object({}) }, async () => {
      try {
        return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, data: await storageAudit() }) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const,
          text: JSON.stringify({ ok: false, error: toResult(error) }) }] };
      }
    });
  async function rootCall(operation: RootOperation) {
    try {
      if (!rootHelperSocket) throw new AgentError('ROOT_DISABLED', 'VPS root mode is not enabled on the relay');
      return { content: [{ type: 'text' as const,
        text: JSON.stringify({ ok: true, data: await callRootHelper(rootHelperSocket, operation) }) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text' as const,
        text: JSON.stringify({ ok: false, error: toResult(error) }) }] };
    }
  }
  server.registerTool('vps_host_status', { ...auth,
    description: 'Fast read-only VPS health snapshot: uptime, host RAM/load, Docker count and relay warning count; no raw logs or arbitrary commands.',
    annotations: { readOnlyHint: true }, inputSchema: z.object({}) }, async () => {
      try {
        return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, data: await vpsHostStatus() }) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const,
          text: JSON.stringify({ ok: false, error: toResult(error) }) }] };
      }
    });
  server.registerTool('vps_iteration_list', { ...auth,
    description: 'Read bounded persistent VPS improvement/decision notes, kept separately from temporary command jobs.',
    annotations: { readOnlyHint: true }, inputSchema: z.object({
      limit: z.number().int().min(1).max(50).default(20),
      category: z.enum(['observation', 'improvement', 'regression', 'decision']).optional(),
    }) }, async ({ limit, category }) => {
      try {
        return { content: [{ type: 'text' as const, text: JSON.stringify({
          ok: true, data: await listVpsIterations(limit, category),
        }) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const,
          text: JSON.stringify({ ok: false, error: toResult(error) }) }] };
      }
    });
  server.registerTool('vps_iteration_record', { ...auth,
    description: 'Persist one short, structured MCP improvement note on the VPS. Never use for credentials, logs or arbitrary files. Changes journal only.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: z.object({
      category: z.enum(['observation', 'improvement', 'regression', 'decision']),
      title: z.string().min(3).max(120),
      finding: z.string().min(3).max(400),
      outcome: z.string().min(3).max(400),
      nextAction: z.string().max(240).optional(),
    }).strict() }, async args => {
      try {
        return { content: [{ type: 'text' as const, text: JSON.stringify({
          ok: true, data: await recordVpsIteration(args),
        }) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const,
          text: JSON.stringify({ ok: false, error: toResult(error) }) }] };
      }
    });
  server.registerTool('vps_root_status', { ...auth,
    description: 'Check whether the owner-enabled, high-risk VPS root executor is available (no elevated action)',
    annotations: { readOnlyHint: true }, inputSchema: z.object({}) }, () => rootCall({ action: 'status' }));
  server.registerTool('vps_sandbox_status', { ...auth,
    description: 'Read-only readiness and enforced resource limits of the separate unprivileged VPS JavaScript sandbox.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: z.object({}).strict() }, () => rootCall({ action: 'sandbox_status' }));
  server.registerTool('vps_root_exec', { ...auth,
    description: 'HIGH RISK: execute arbitrary argv as root on the VPS, with full filesystem and OS control. Use vps_root_poll for output. Only works when the separate root helper has been intentionally enabled.',
    annotations: { destructiveHint: true }, inputSchema: z.object({
      argv: z.array(z.string().max(4000)).min(1).max(64), cwd: z.string().min(1).max(4096),
      timeoutMs: z.number().int().min(100).max(300_000).default(30_000),
    }) }, ({ argv, cwd, timeoutMs }) => rootCall({ action: 'start', argv, cwd, timeoutMs }));
  server.registerTool('vps_root_poll', { ...auth,
    description: 'Read bounded output and exit status from a previously started VPS root command',
    annotations: { readOnlyHint: true }, inputSchema: z.object({ executionId: z.string().uuid() }) },
    ({ executionId }) => rootCall({ action: 'poll', executionId }));
  server.registerTool('vps_root_cancel', { ...auth,
    description: 'Terminate one VPS root execution and its process group',
    annotations: { destructiveHint: true }, inputSchema: z.object({ executionId: z.string().uuid() }) },
    ({ executionId }) => rootCall({ action: 'cancel', executionId }));
  server.registerTool('fs_list', { ...auth, description: 'List an approved directory on the connected Mac',
    annotations: { readOnlyHint: true }, inputSchema: z.object({ path: z.string() }) },
    args => channel.call('fs_list', args));
  server.registerTool('fs_read', { ...auth, description: 'Read a bounded UTF-8 file in an approved Mac directory',
    annotations: { readOnlyHint: true }, inputSchema: z.object({ path: z.string() }) },
    args => channel.call('fs_read', args));
  server.registerTool('fs_stat', { ...auth, description: 'Inspect an approved Mac file or directory',
    annotations: { readOnlyHint: true }, inputSchema: z.object({ path: z.string() }) },
    args => channel.call('fs_stat', args));
  server.registerTool('fs_search', { ...auth, description: 'Search literal text in authorized Mac files',
    annotations: { readOnlyHint: true }, inputSchema: z.object({ directory: z.string(), query: z.string().min(1), limit: z.number().int().min(1).max(100).default(50) }) },
    args => channel.call('fs_search', args));
  server.registerTool('fs_apply_patch', { ...auth, description: 'Replace one expected text occurrence (requires locally enabled writes)',
    annotations: { destructiveHint: true }, inputSchema: z.object({ path: z.string(), expectedText: z.string().min(1), replacementText: z.string(), expectedSha256: z.string().length(64).optional() }) },
    args => channel.call('fs_apply_patch', args));
  server.registerTool('process_list', { ...auth, description: 'List up to 100 current-user Mac processes without command-line arguments',
    annotations: { readOnlyHint: true }, inputSchema: z.object({ filter: z.string().min(1).max(100).optional() }) },
    args => channel.call('process_list', args));
  server.registerTool('process_info', { ...auth, description: 'Inspect a current-user Mac process by PID',
    annotations: { readOnlyHint: true }, inputSchema: z.object({ pid: z.number().int().positive() }) },
    args => channel.call('process_info', args));
  server.registerTool('process_stop', { ...auth, description: 'Gracefully stop a locally allowlisted user process with start-time confirmation',
    annotations: { destructiveHint: true }, inputSchema: z.object({ pid: z.number().int().positive(), expectedStartedAt: z.string().min(10).max(100) }) },
    args => channel.call('process_stop', args));
  server.registerTool('system_status', { ...auth, description: 'Inspect Mac uptime, memory, CPU load and approved-root disk capacity',
    annotations: { readOnlyHint: true }, inputSchema: z.object({}) },
    args => channel.call('system_status', args));
  server.registerTool('system_app_open', { ...auth, description: 'Open a locally allowlisted macOS app; does not expose a shell',
    inputSchema: z.object({ profile: z.string() }) }, args => channel.call('system_app_open', args));
  server.registerTool('system_service_status', { ...auth, description: 'Inspect an allowlisted current-user launchd service',
    annotations: { readOnlyHint: true }, inputSchema: z.object({ label: z.string() }) },
    args => channel.call('system_service_status', args));
  server.registerTool('system_service_restart', { ...auth, description: 'Restart an allowlisted user launchd service (agent itself excluded)',
    annotations: { destructiveHint: true }, inputSchema: z.object({ label: z.string() }) },
    args => channel.call('system_service_restart', args));
  for (const action of ['status', 'diff', 'log'] as const) {
    server.registerTool(`git_${action}`, { ...auth, description: `Read-only git ${action} in an approved Mac directory`,
      annotations: { readOnlyHint: true }, inputSchema: z.object({ directory: z.string() }) },
      args => channel.call(`git_${action}`, args));
  }
  server.registerTool('terminal_start', { ...auth, description: 'Run a locally approved exact command profile (no shell)',
    inputSchema: z.object({ profile: z.string() }) }, args => channel.call('terminal_start', args));
  server.registerTool('mac_user_exec', { ...auth, description: 'Execute arbitrary argv with Mac login-user privileges after the owner locally enables fullUserMode; use terminal_poll for output',
    annotations: { destructiveHint: true }, inputSchema: z.object({ argv: z.array(z.string().max(4000)).min(1).max(64), cwd: z.string().min(1).max(4096),
      timeoutMs: z.number().int().min(100).max(300_000).default(30_000) }) }, args => channel.call('mac_user_exec', args));
  server.registerTool('terminal_poll', { ...auth, description: 'Read bounded output for a local execution',
    annotations: { readOnlyHint: true }, inputSchema: z.object({ executionId: z.string().uuid() }) },
    args => channel.call('terminal_poll', args));
  server.registerTool('terminal_cancel', { ...auth, description: 'Stop one approved local execution',
    inputSchema: z.object({ executionId: z.string().uuid() }) }, args => channel.call('terminal_cancel', args));
  server.registerTool('iphone_status', { ...auth, description: 'Read Mac Appium service and iPhone session status (requires local owner opt-in)',
    annotations: { readOnlyHint: true }, inputSchema: z.object({}) }, args => channel.call('iphone_status', args));
  server.registerTool('iphone_appium_server_start', { ...auth, description: 'Start the locally allowlisted Mac Appium executable bound to loopback, without a shell',
    inputSchema: z.object({}) }, args => channel.call('iphone_appium_server_start', args));
  server.registerTool('iphone_appium_server_stop', { ...auth, description: 'Stop only the Appium process started by the Mac agent',
    inputSchema: z.object({}) }, args => channel.call('iphone_appium_server_stop', args));
  server.registerTool('iphone_session_start', { ...auth, description: 'Start a locally configured iPhone XCUITest session; call iphone_status to poll progress',
    inputSchema: z.object({}) }, args => channel.call('iphone_session_start', args));
  server.registerTool('iphone_session_stop', { ...auth, description: 'End the active Appium iPhone session',
    inputSchema: z.object({}) }, args => channel.call('iphone_session_stop', args));
  server.registerTool('iphone_ui_tree', { ...auth, description: 'Read bounded iPhone UI hierarchy, potentially containing private on-screen text',
    annotations: { readOnlyHint: true }, inputSchema: z.object({ maxCharacters: z.number().int().min(100).max(35_000).default(12_000) }) },
    args => channel.call('iphone_ui_tree', args));
  server.registerTool('iphone_tap', { ...auth, description: 'Tap a coordinate on the currently connected iPhone',
    inputSchema: z.object({ x: z.number().int().min(0).max(4096), y: z.number().int().min(0).max(4096) }) },
    args => channel.call('iphone_tap', args));
  server.registerTool('iphone_swipe', { ...auth, description: 'Perform a bounded touch swipe on the currently connected iPhone',
    inputSchema: z.object({ fromX: z.number().int().min(0).max(4096), fromY: z.number().int().min(0).max(4096),
      toX: z.number().int().min(0).max(4096), toY: z.number().int().min(0).max(4096),
      durationMs: z.number().int().min(100).max(3000).default(450) }) },
    args => channel.call('iphone_swipe', args));
  server.registerTool('iphone_app_open', { ...auth, description: 'Activate only an iPhone app that the Mac owner allowlisted',
    inputSchema: z.object({ bundleId: z.string().min(3).max(150) }) }, args => channel.call('iphone_app_open', args));
  server.registerTool('iphone_screenshot', { ...auth, description: 'Return an iPhone screenshot as an image; may expose private screen content',
    annotations: { readOnlyHint: true }, inputSchema: z.object({}) }, args => channel.call('iphone_screenshot', args));
  server.registerTool('device_info', { ...auth, description: 'Connected Mac device information',
    annotations: { readOnlyHint: true }, inputSchema: z.object({}) }, args => channel.call('device_info', args));
  server.registerTool('device_status', { ...auth, description: 'Connected Mac access and permissions',
    annotations: { readOnlyHint: true }, inputSchema: z.object({}) }, args => channel.call('device_status', args));
  server.registerTool('device_disconnect', { ...auth, description: 'Revoke local access until manually resumed on the Mac',
    inputSchema: z.object({}) }, args => channel.call('device_disconnect', args));
  // Explicit device namespace; never route secondary calls to the primary Mac.
  if (secondaryMac) {
    server.registerTool('secondary_mac_fs_list', { ...auth, description: 'Cacabill / secondary Mac only: List an approved directory on the connected Mac',
      annotations: { readOnlyHint: true }, inputSchema: z.object({ path: z.string() }) },
      args => secondaryMac.call('fs_list', args));
    server.registerTool('secondary_mac_fs_read', { ...auth, description: 'Cacabill / secondary Mac only: Read a bounded UTF-8 file in an approved Mac directory',
      annotations: { readOnlyHint: true }, inputSchema: z.object({ path: z.string() }) },
      args => secondaryMac.call('fs_read', args));
    server.registerTool('secondary_mac_fs_stat', { ...auth, description: 'Cacabill / secondary Mac only: Inspect an approved Mac file or directory',
      annotations: { readOnlyHint: true }, inputSchema: z.object({ path: z.string() }) },
      args => secondaryMac.call('fs_stat', args));
    server.registerTool('secondary_mac_fs_search', { ...auth, description: 'Cacabill / secondary Mac only: Search literal text in authorized Mac files',
      annotations: { readOnlyHint: true }, inputSchema: z.object({ directory: z.string(), query: z.string().min(1), limit: z.number().int().min(1).max(100).default(50) }) },
      args => secondaryMac.call('fs_search', args));
    server.registerTool('secondary_mac_fs_apply_patch', { ...auth, description: 'Cacabill / secondary Mac only: Replace one expected text occurrence (requires locally enabled writes)',
      annotations: { destructiveHint: true }, inputSchema: z.object({ path: z.string(), expectedText: z.string().min(1), replacementText: z.string(), expectedSha256: z.string().length(64).optional() }) },
      args => secondaryMac.call('fs_apply_patch', args));
    server.registerTool('secondary_mac_process_list', { ...auth, description: 'Cacabill / secondary Mac only: List up to 100 current-user Mac processes without command-line arguments',
      annotations: { readOnlyHint: true }, inputSchema: z.object({ filter: z.string().min(1).max(100).optional() }) },
      args => secondaryMac.call('process_list', args));
    server.registerTool('secondary_mac_process_info', { ...auth, description: 'Cacabill / secondary Mac only: Inspect a current-user Mac process by PID',
      annotations: { readOnlyHint: true }, inputSchema: z.object({ pid: z.number().int().positive() }) },
      args => secondaryMac.call('process_info', args));
    server.registerTool('secondary_mac_process_stop', { ...auth, description: 'Cacabill / secondary Mac only: Gracefully stop a locally allowlisted user process with start-time confirmation',
      annotations: { destructiveHint: true }, inputSchema: z.object({ pid: z.number().int().positive(), expectedStartedAt: z.string().min(10).max(100) }) },
      args => secondaryMac.call('process_stop', args));
    server.registerTool('secondary_mac_system_status', { ...auth, description: 'Cacabill / secondary Mac only: Inspect Mac uptime, memory, CPU load and approved-root disk capacity',
      annotations: { readOnlyHint: true }, inputSchema: z.object({}) },
      args => secondaryMac.call('system_status', args));
    server.registerTool('secondary_mac_system_app_open', { ...auth, description: 'Cacabill / secondary Mac only: Open a locally allowlisted macOS app; does not expose a shell',
      inputSchema: z.object({ profile: z.string() }) }, args => secondaryMac.call('system_app_open', args));
    server.registerTool('secondary_mac_system_service_status', { ...auth, description: 'Cacabill / secondary Mac only: Inspect an allowlisted current-user launchd service',
      annotations: { readOnlyHint: true }, inputSchema: z.object({ label: z.string() }) },
      args => secondaryMac.call('system_service_status', args));
    server.registerTool('secondary_mac_system_service_restart', { ...auth, description: 'Cacabill / secondary Mac only: Restart an allowlisted user launchd service (agent itself excluded)',
      annotations: { destructiveHint: true }, inputSchema: z.object({ label: z.string() }) },
      args => secondaryMac.call('system_service_restart', args));
    for (const action of ['status', 'diff', 'log'] as const) {
      server.registerTool(`secondary_mac_git_${action}`, { ...auth, description: `Secondary Mac only: Read-only git ${action} in an approved Mac directory`,
        annotations: { readOnlyHint: true }, inputSchema: z.object({ directory: z.string() }) },
        args => secondaryMac.call(`git_${action}`, args));
    }
    server.registerTool('secondary_mac_terminal_start', { ...auth, description: 'Cacabill / secondary Mac only: Run a locally approved exact command profile (no shell)',
      inputSchema: z.object({ profile: z.string() }) }, args => secondaryMac.call('terminal_start', args));
    server.registerTool('secondary_mac_mac_user_exec', { ...auth, description: 'Cacabill / secondary Mac only: Execute arbitrary argv with Mac login-user privileges after the owner locally enables fullUserMode; use terminal_poll for output',
      annotations: { destructiveHint: true }, inputSchema: z.object({ argv: z.array(z.string().max(4000)).min(1).max(64), cwd: z.string().min(1).max(4096),
        timeoutMs: z.number().int().min(100).max(300_000).default(30_000) }) }, args => secondaryMac.call('mac_user_exec', args));
    server.registerTool('secondary_mac_terminal_poll', { ...auth, description: 'Cacabill / secondary Mac only: Read bounded output for a local execution',
      annotations: { readOnlyHint: true }, inputSchema: z.object({ executionId: z.string().uuid() }) },
      args => secondaryMac.call('terminal_poll', args));
    server.registerTool('secondary_mac_terminal_cancel', { ...auth, description: 'Cacabill / secondary Mac only: Stop one approved local execution',
      inputSchema: z.object({ executionId: z.string().uuid() }) }, args => secondaryMac.call('terminal_cancel', args));
    server.registerTool('secondary_mac_iphone_status', { ...auth, description: 'Cacabill / secondary Mac only: Read Mac Appium service and iPhone session status (requires local owner opt-in)',
      annotations: { readOnlyHint: true }, inputSchema: z.object({}) }, args => secondaryMac.call('iphone_status', args));
    server.registerTool('secondary_mac_iphone_appium_server_start', { ...auth, description: 'Cacabill / secondary Mac only: Start the locally allowlisted Mac Appium executable bound to loopback, without a shell',
      inputSchema: z.object({}) }, args => secondaryMac.call('iphone_appium_server_start', args));
    server.registerTool('secondary_mac_iphone_appium_server_stop', { ...auth, description: 'Cacabill / secondary Mac only: Stop only the Appium process started by the Mac agent',
      inputSchema: z.object({}) }, args => secondaryMac.call('iphone_appium_server_stop', args));
    server.registerTool('secondary_mac_iphone_session_start', { ...auth, description: 'Cacabill / secondary Mac only: Start a locally configured iPhone XCUITest session; call iphone_status to poll progress',
      inputSchema: z.object({}) }, args => secondaryMac.call('iphone_session_start', args));
    server.registerTool('secondary_mac_iphone_session_stop', { ...auth, description: 'Cacabill / secondary Mac only: End the active Appium iPhone session',
      inputSchema: z.object({}) }, args => secondaryMac.call('iphone_session_stop', args));
    server.registerTool('secondary_mac_iphone_ui_tree', { ...auth, description: 'Cacabill / secondary Mac only: Read bounded iPhone UI hierarchy, potentially containing private on-screen text',
      annotations: { readOnlyHint: true }, inputSchema: z.object({ maxCharacters: z.number().int().min(100).max(35_000).default(12_000) }) },
      args => secondaryMac.call('iphone_ui_tree', args));
    server.registerTool('secondary_mac_iphone_tap', { ...auth, description: 'Cacabill / secondary Mac only: Tap a coordinate on the currently connected iPhone',
      inputSchema: z.object({ x: z.number().int().min(0).max(4096), y: z.number().int().min(0).max(4096) }) },
      args => secondaryMac.call('iphone_tap', args));
    server.registerTool('secondary_mac_iphone_swipe', { ...auth, description: 'Cacabill / secondary Mac only: Perform a bounded touch swipe on the currently connected iPhone',
      inputSchema: z.object({ fromX: z.number().int().min(0).max(4096), fromY: z.number().int().min(0).max(4096),
        toX: z.number().int().min(0).max(4096), toY: z.number().int().min(0).max(4096),
        durationMs: z.number().int().min(100).max(3000).default(450) }) },
      args => secondaryMac.call('iphone_swipe', args));
    server.registerTool('secondary_mac_iphone_app_open', { ...auth, description: 'Cacabill / secondary Mac only: Activate only an iPhone app that the Mac owner allowlisted',
      inputSchema: z.object({ bundleId: z.string().min(3).max(150) }) }, args => secondaryMac.call('iphone_app_open', args));
    server.registerTool('secondary_mac_iphone_screenshot', { ...auth, description: 'Cacabill / secondary Mac only: Return an iPhone screenshot as an image; may expose private screen content',
      annotations: { readOnlyHint: true }, inputSchema: z.object({}) }, args => secondaryMac.call('iphone_screenshot', args));
    server.registerTool('secondary_mac_device_info', { ...auth, description: 'Cacabill / secondary Mac only: Connected Mac device information',
      annotations: { readOnlyHint: true }, inputSchema: z.object({}) }, args => secondaryMac.call('device_info', args));
    server.registerTool('secondary_mac_device_status', { ...auth, description: 'Cacabill / secondary Mac only: Connected Mac access and permissions',
      annotations: { readOnlyHint: true }, inputSchema: z.object({}) }, args => secondaryMac.call('device_status', args));
    server.registerTool('secondary_mac_device_disconnect', { ...auth, description: 'Cacabill / secondary Mac only: Revoke local access until manually resumed on the Mac',
      inputSchema: z.object({}) }, args => secondaryMac.call('device_disconnect', args));
  }
  // An intentionally narrow batch: all children are individually read-only and schema-validated.
  // This is not a remote script runner and cannot call privileged, write or recursive batch tools.
  const batchValidators = {
    vps_storage_audit: z.object({}).strict(),
    vps_host_status: z.object({}).strict(),
    vps_root_status: z.object({}).strict(),
    vps_iteration_list: z.object({
      limit: z.number().int().min(1).max(50).default(20),
      category: z.enum(['observation', 'improvement', 'regression', 'decision']).optional(),
    }).strict(),
    fs_list: z.object({ path: z.string().min(1).max(4096) }).strict(),
    fs_read: z.object({ path: z.string().min(1).max(4096) }).strict(),
    fs_stat: z.object({ path: z.string().min(1).max(4096) }).strict(),
    fs_search: z.object({ directory: z.string().min(1).max(4096),
      query: z.string().min(1).max(300), limit: z.number().int().min(1).max(100).default(50) }).strict(),
    process_list: z.object({ filter: z.string().min(1).max(100).optional() }).strict(),
    process_info: z.object({ pid: z.number().int().positive() }).strict(),
    system_status: z.object({}).strict(),
    system_service_status: z.object({ label: z.string().min(1).max(120) }).strict(),
    git_status: z.object({ directory: z.string().min(1).max(4096) }).strict(),
    git_diff: z.object({ directory: z.string().min(1).max(4096) }).strict(),
    git_log: z.object({ directory: z.string().min(1).max(4096) }).strict(),
    device_info: z.object({}).strict(),
    device_status: z.object({}).strict(),
    iphone_status: z.object({}).strict(),
  };
  const batchToolNames = Object.keys(batchValidators) as [keyof typeof batchValidators,
    ...(keyof typeof batchValidators)[]];
  const batchOperationSchema = z.object({
    tool: z.enum(batchToolNames),
    args: z.record(z.string(), z.unknown()).default({}),
  }).strict();
  const batchModeSchema = z.enum(['parallel', 'sequential']).default('parallel');
  const batchReadSchema = z.object({
    operations: z.array(batchOperationSchema).min(1).max(8),
    mode: batchModeSchema,
  }).strict();
  type BatchRequest = z.infer<typeof batchReadSchema>;
  async function executeReadBatch({ operations, mode }: BatchRequest) {
      const startedAt = Date.now();
      type BatchItem = { index: number; tool: string; ok: boolean; durationMs: number;
        data?: unknown; error?: unknown };
      const results: BatchItem[] = new Array(operations.length);
      const execute = async (index: number): Promise<BatchItem> => {
        const op = operations[index]!;
        const start = Date.now();
        try {
          const args = batchValidators[op.tool].parse(op.args) as Record<string, unknown>;
          let reply;
          if (op.tool === 'vps_storage_audit') {
            reply = { ok: true, data: await storageAudit() };
          } else if (op.tool === 'vps_host_status') {
            reply = { ok: true, data: await vpsHostStatus() };
          } else if (op.tool === 'vps_iteration_list') {
            reply = { ok: true, data: await listVpsIterations(args.limit as number,
              args.category as 'observation' | 'improvement' | 'regression' | 'decision' | undefined) };
          } else {
            const response = op.tool === 'vps_root_status'
              ? await rootCall({ action: 'status' }) : await channel.call(op.tool, args);
            const body = response.content.find(item => item.type === 'text');
            if (!body || body.type !== 'text') throw new AgentError('INVALID_REPLY', 'Expected text result');
            reply = JSON.parse(body.text) as { ok: boolean; data?: unknown; error?: unknown };
          }
          if (Buffer.byteLength(JSON.stringify(reply)) > 32_768) {
            throw new AgentError('BATCH_RESULT_TOO_LARGE', 'Use the individual tool for this large result');
          }
          return { index, tool: op.tool, ok: reply.ok === true, durationMs: Date.now() - start,
            ...(reply.ok ? { data: reply.data } : { error: reply.error }) };
        } catch (error) {
          return { index, tool: op.tool, ok: false, durationMs: Date.now() - start,
            error: toResult(error) };
        }
      };
      let cursor = 0;
      const count = mode === 'sequential' ? 1 : Math.min(4, operations.length);
      await Promise.all(Array.from({ length: count }, async () => {
        while (cursor < operations.length) {
          const index = cursor++;
          results[index] = await execute(index);
        }
      }));
      return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, data: {
        mode, operationCount: operations.length, succeeded: results.filter(item => item.ok).length,
        elapsedMs: Date.now() - startedAt, results,
      } }) }] };
  }
  server.registerTool('batch_read', { ...auth,
    description: 'Run up to 8 independent READ-ONLY Mac/VPS checks in one call; 4 workers in parallel or sequential. Per-step errors are isolated. No shell, writes, root exec or script upload.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: batchReadSchema,
  }, executeReadBatch);
  server.registerTool('sandbox_execute', { ...auth,
    description: 'Run an AI-authored JavaScript program in a no-network, no-host-mount, credential-free rootless Podman sandbox on the VPS. Optionally fetch up to 8 approved READ-ONLY checks first (max 4 parallel). The script reads a preloaded MCP_INPUTS variable containing {mode, operationCount, succeeded, elapsedMs, results}; print results using console.log. No arbitrary host MCP calls or writes; one sandbox at a time, 30s / 256MiB / 1CPU / 32 PIDs.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: z.object({
      script: z.string().min(1).max(16_384),
      operations: z.array(batchOperationSchema).max(8).default([]),
      mode: batchModeSchema,
    }).strict(),
  }, async ({ script, operations, mode }) => {
    try {
      // Run all requested read-only tools within the same MCP request, then pass only
      // their bounded output data to an isolated container; never pass relay env.
      let batchData: unknown = {
        mode, operationCount: 0, succeeded: 0, elapsedMs: 0, results: [],
      };
      if (operations.length) {
        const batchResult = await executeReadBatch({ operations, mode });
        const body = batchResult.content.find(item => item.type === 'text');
        if (!body || body.type !== 'text') throw new AgentError('INVALID_REPLY', 'Batch returned no data');
        const parsed = JSON.parse(body.text) as { ok: boolean; data?: unknown };
        if (!parsed.ok) throw new AgentError('INVALID_REPLY', 'Batch failed');
        batchData = parsed.data;
      }
      const inputsJson = JSON.stringify(batchData);
      if (Buffer.byteLength(inputsJson) > 64_000) {
        throw new AgentError('BATCH_RESULT_TOO_LARGE',
          'Sandbox inputs exceed 64KB; narrow the read operations or use batch_read');
      }
      if (!rootHelperSocket) throw new AgentError('SANDBOX_DISABLED', 'Root helper not enabled');
      const sandboxResult = await callRootHelper(rootHelperSocket, { action: 'sandbox', script, inputsJson });
      const success = (sandboxResult as { status?: string }).status === 'completed';
      return { ...(success ? {} : { isError: true }), content: [{ type: 'text' as const,
        text: JSON.stringify({ ok: success, data: { batch: batchData, sandbox: sandboxResult } }) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text' as const,
        text: JSON.stringify({ ok: false, error: toResult(error) }) }] };
    }
  });
  return server;
}
