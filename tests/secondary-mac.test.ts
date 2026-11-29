import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import WebSocket from 'ws';
import { startRelayServer, validateRelayConfig, type RelayConfig } from '../src/relay-server.js';

const primary = 'test-primary-0123456789-0123456789';
const secondary = 'a'.repeat(64);
const windowsToken = 'b'.repeat(64);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const config: RelayConfig = { publicOrigin: 'https://mcp.example.test',
  authIssuer: 'https://auth.example.test', jwksUrl: 'https://auth.example.test/keys',
  ownerSubject: 'owner', deviceToken: primary, bind: '127.0.0.1', port: 0,
  secondaryMacFingerprint: hash(secondary), windowsDeviceFingerprint: hash(windowsToken) };

test('secondary Mac credentials must be distinct', () => {
  assert.doesNotThrow(() => validateRelayConfig(config));
  assert.throws(() => validateRelayConfig({ ...config, secondaryMacFingerprint: hash(primary) }), /distinct/);
  assert.throws(() => validateRelayConfig({ ...config, secondaryMacFingerprint: hash(windowsToken) }), /distinct/);
  assert.throws(() => validateRelayConfig({ ...config, secondaryMacFingerprint: 'invalid' }), /distinct/);
});

test('secondary Mac routes independently, rejects invalid credentials and never falls back', async () => {
  const relay = await startRelayServer(config, async token => token === 'authorized-test-token');
  const client = new Client({ name: 'secondary-test', version: '1.0.0' });
  const sockets: WebSocket[] = [];
  const url = `ws://127.0.0.1:${relay.port}/agent/ws`;
  function connect(token: string, label: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
      sockets.push(socket);
      socket.once('open', () => resolve(socket));
      socket.once('error', reject);
      socket.once('unexpected-response', (_, response) => { response.resume(); reject(new Error('HTTP ' + response.statusCode)); });
      socket.on('message', frame => {
        const request = JSON.parse(frame.toString());
        socket.send(JSON.stringify({ type: 'reply', id: request.id, result: { content: [
          { type: 'text', text: JSON.stringify({ label, name: request.name, args: request.args }) }
        ] } }));
      });
    });
  }
  try {
    await connect(primary, 'primary');
    await connect(secondary, 'secondary');
    await assert.rejects(connect('c'.repeat(64), 'invalid'), /403/);
    await assert.rejects(connect(secondary, 'duplicate'), /403/);
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${relay.port}/mcp`),
      { authProvider: { token: async () => 'authorized-test-token' } }));
    const names = (await client.listTools()).tools.map(tool => tool.name);
    assert.ok(names.includes('secondary_mac_device_status'));
    assert.ok(names.includes('secondary_mac_terminal_start'));
    assert.ok(names.includes('windows_device_status'));
    assert.ok(names.includes('secondary_mac_mac_user_exec'));
    assert.ok(names.includes('secondary_mac_fs_read'));
    assert.ok(names.includes('secondary_mac_device_disconnect'));
    assert.ok(!names.includes('secondary_mac_vps_root_exec'));
    const first = await client.callTool({ name: 'device_status', arguments: {} });
    const second = await client.callTool({ name: 'secondary_mac_device_status', arguments: {} });
    assert.match(JSON.stringify(first.content), /primary/);
    assert.match(JSON.stringify(second.content), /secondary/);
    const profile = await client.callTool({ name: 'secondary_mac_terminal_start', arguments: { profile: 'browser-read' } });
    assert.match(JSON.stringify(profile.content), /browser-read/);
    const exec = await client.callTool({ name: 'secondary_mac_mac_user_exec', arguments: { argv: ['/usr/bin/true'], cwd: '/tmp', timeoutMs: 1000 } });
    assert.match(JSON.stringify(exec.content), /secondary/);
    assert.match(JSON.stringify(exec.content), /mac_user_exec/);
    const read = await client.callTool({ name: 'secondary_mac_fs_read', arguments: { path: '/tmp/test' } });
    assert.match(JSON.stringify(read.content), /secondary/);
    await new Promise<void>(resolve => { sockets[1]!.once('close', () => resolve()); sockets[1]!.close(); });
    const offline = await client.callTool({ name: 'secondary_mac_device_status', arguments: {} });
    assert.equal(offline.isError, true);
    assert.match(JSON.stringify(offline.content), /offline/);
    const stillPrimary = await client.callTool({ name: 'device_status', arguments: {} });
    assert.match(JSON.stringify(stillPrimary.content), /primary/);
  } finally {
    await client.close();
    for (const socket of sockets) socket.terminate();
    await relay.close();
  }
});
