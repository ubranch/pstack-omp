import { expect, test } from "bun:test";
import potetomode from "./index.js";

const entry = (pinned) => ({ type: "custom", customType: "poteto-mode", data: { pinned } });
function host(flag = true) {
  const events = new Map();
  let command, shortcut, entries = [], messages = [], status = "";
  const ctx = {
    sessionManager: { getBranch: () => entries, buildSessionContext: () => ({ messages }) },
    ui: { theme: { fg: (_color, text) => text }, setStatus: (_key, value) => { status = value; }, notify() {} },
  };
  potetomode({
    registerCommand: (_name, value) => { command = value.handler; },
    registerFlag() {},
    registerShortcut: (_name, value) => { shortcut = value.handler; },
    on: (name, handler) => events.set(name, handler),
    getFlag: () => flag,
    appendEntry: (_name, data) => entries.push(entry(data.pinned)),
    sendUserMessage() {},
  });
  return {
    start: async (branch = []) => { entries = branch; messages = []; await events.get("session_start")({}, ctx); },
    before: async () => {
      const result = await events.get("before_agent_start")({ systemPrompt: ["original"] }, ctx);
      if (result?.message) messages.push(result.message);
      return result;
    },
    compact: () => { messages = []; },
    command: (args) => command(args, ctx),
    shortcut: () => shortcut(ctx),
    status: () => status,
  };
}

test("persisted explicit off survives a restart with --poteto", async () => {
  const session = host();
  await session.start([entry(false)]);
  expect(await session.before()).toBeUndefined();
});

test("--poteto still enables a session without a saved override", async () => {
  const session = host();
  await session.start();
  expect((await session.before()).message.content).toContain("poteto-mode is PINNED");
});

test("malformed stored booleans never activate the pin", async () => {
  const session = host();
  for (const pinned of ["false", 1, null, undefined]) {
    await session.start([entry(pinned)]);
    expect(await session.before()).toBeUndefined();
  }
});

test("latest entry wins and a new session resets the previous override", async () => {
  const session = host();
  await session.start([entry(true), entry(false)]);
  expect(await session.before()).toBeUndefined();
  await session.start();
  expect(await session.before()).toBeDefined();
  await session.start([entry(false), entry(true)]);
  expect(await session.before()).toBeDefined();
});

test("shortcut, status, command and injection share one effective state", async () => {
  const session = host();
  await session.start();
  expect(session.status()).toContain("PINNED");
  session.shortcut();
  expect(session.status()).toBe("");
  expect(await session.before()).toBeUndefined();
  await session.command("on");
  expect(session.status()).toContain("PINNED");
  expect(await session.before()).toBeDefined();
  await session.command("off");
  expect((await session.before()).message.content).toContain("UNPINNED");
  expect(await session.before()).toBeUndefined();
});

test("the reminder is appended once per context and never touches the system prompt", async () => {
  const session = host();
  await session.start();
  const first = await session.before();
  expect(first.systemPrompt).toBeUndefined();
  expect(first.message.content).toContain("PINNED");
  expect(await session.before()).toBeUndefined();
  session.compact();
  expect((await session.before()).message.content).toContain("PINNED");
});
