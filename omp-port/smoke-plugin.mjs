#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const [pluginPath] = process.argv.slice(2);
assert(pluginPath, 'Usage: node omp-port/smoke-plugin.mjs <plugin-path>');
const plugin = resolve(pluginPath);
const home = await mkdtemp(resolve(tmpdir(), 'pstack-smoke-'));

// The only model is this loopback server, so turns are real but nothing leaves the machine.
const sent = [];
const server = createServer(async (request, response) => {
  if (request.method !== 'POST') return response.writeHead(404).end();
  let body = '';
  for await (const chunk of request) body += chunk;
  const { messages } = JSON.parse(body);
  // OMP also probes a new model with bare questions; only session turns carry a system prompt.
  if (messages[0].role !== 'user') sent.push(messages);
  const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'offline', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`${chunk({ role: 'assistant', content: 'ok' }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`);
});
await new Promise(listening => server.listen(0, '127.0.0.1', listening));
await writeFile(resolve(home, 'models.yml'), JSON.stringify({
  providers: {
    offline: {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'offline', api: 'openai-completions',
      models: [{ id: 'offline', name: 'offline', input: ['text'], contextWindow: 200000, maxTokens: 1000 }],
    }
  }
}));

const env = { ...process.env, PI_CONFIG_DIR: '.', PI_CODING_AGENT_DIR: home, HOME: home, USERPROFILE: home };
for (const key of Object.keys(env)) {
  if (/^(?:OMP_PROFILE|(?:OMP|PI)_CONFIG_FILES)$|API_KEY|TOKEN|SECRET|PASSWORD/i.test(key)) delete env[key];
}
const child = spawn(process.platform === 'win32' ? 'omp.exe' : 'omp', [
  '--mode', 'rpc', '--no-session', '--no-title', '--no-extensions',
  '--no-rules', '--no-lsp', '--tools', 'read', '--plugin-dir', plugin,
  '-e', resolve(plugin, 'extensions/potetomode/index.js'), '--model', 'offline/offline',
], { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let spawnError, stderr = '';
child.on('error', error => { spawnError = error; });
child.stderr.on('data', data => { stderr += data; });
const exited = new Promise(resolveExit => child.once('close', code => resolveExit(code)));
const timer = setTimeout(() => child.kill(), 60000);
let nextId = 0;

async function frame() {
  const { value, done } = await lines.next();
  assert(!done, spawnError?.message ?? `OMP ended before completing the RPC check\n${stderr}`);
  return JSON.parse(value);
}

async function request(type, fields = {}) {
  const id = String(++nextId);
  child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
  while (true) {
    const message = await frame();
    if (message.id !== id) continue;
    if (message.type === 'response') {
      assert.equal(message.success, true, `RPC ${type} failed: ${message.error}`);
      if (type !== 'prompt' || message.data?.agentInvoked === false) return message.data;
    }
    if (message.type === 'prompt_result') {
      assert.equal(message.status, 'completed', message.error);
      return message;
    }
  }
}

// Runs one real turn and returns the messages the provider received for it.
async function turn(message) {
  const before = sent.length;
  await request('prompt', { message });
  assert.equal(sent.length, before + 1, `"${message}" must reach the provider once`);
  return sent.at(-1);
}

async function pin(argument, pinned) {
  const before = sent.length;
  await request('prompt', { message: `/poteto-mode ${argument}` });
  assert.equal(sent.length, before, 'Pin commands must complete locally');
  const { entries } = await request('get_entries');
  const entry = entries.filter(entry => entry.type === 'custom' && entry.customType === 'poteto-mode').at(-1);
  assert.equal(entry?.data?.pinned, pinned, `Pin state after ${argument}`);
}

const count = (messages, text) => JSON.stringify(messages).split(text).length - 1;
const PINNED = 'poteto-mode is PINNED', UNPINNED = 'poteto-mode is UNPINNED';

try {
  while ((await frame()).type !== 'ready') { }
  const { commands } = await request('get_available_commands');
  for (const name of ['no-prose', 'reframe', 'statechart', 'sharpen', 'in-your-own-words', 'ketchup-video', 'create-formal-verification-skill', 'maintain-formal-verification-skill']) {
    assert(commands.some(command => command.name === `skill:${name}` && command.source === 'skill'), `Missing skill ${name}`);
  }
  assert(commands.some(command => command.name === 'poteto-mode' && command.source === 'extension'), 'Pin extension not loaded');

  const turns = [await turn('one')];
  await pin('on', true);
  turns.push(await turn('two'), await turn('three'));
  await pin('off', false);
  turns.push(await turn('four'), await turn('five'));

  // Every request must extend the previous one byte for byte, system prompt included.
  for (let i = 1; i < turns.length; i++) {
    assert.equal(JSON.stringify(turns[i].slice(0, turns[i - 1].length)), JSON.stringify(turns[i - 1]), `Turn ${i + 1} changed an earlier message`);
  }
  assert.deepEqual(turns.map(messages => count(messages, PINNED)), [0, 1, 1, 1, 1], 'The reminder is sent once');
  assert.deepEqual(turns.map(messages => count(messages, UNPINNED)), [0, 0, 0, 1, 1], 'The unpin notice is sent once');

  child.stdin.end();
  assert.equal(await exited, 0, 'OMP must exit cleanly');
  assert.doesNotMatch(stderr, /failed to load/i);
  console.log(`PASS: eight checked skills discovered; pin on/off recorded; ${turns.length} offline turns kept the system prompt and history byte-identical; clean RPC shutdown`);
} finally {
  clearTimeout(timer);
  if (child.exitCode === null) child.kill();
  await exited;
  server.closeAllConnections();
  server.close();
  // The OMP daemon of this home exits by itself a few seconds after its last client.
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
