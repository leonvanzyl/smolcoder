// Settings, not messages: /mode, /effort and /models (alias /model, and
// /models next) run at once beside the input loop, even mid-turn. They are
// never queued, never echoed, never a turn, and never flip the session's
// sidebar status. A change mid-turn applies from the agent's next request.
// Driven with real sessions against a fake Ollama that can hold a reply.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const tmpdirs = [];
const tmpdir = (prefix) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpdirs.push(d);
  return d;
};
process.env.SMOLCODER_CONFIG = path.join(tmpdir("smol-side-cfg-"), "config.json");
// Each test starts from an empty config: no recent models from another test.
test.beforeEach(() => fs.writeFileSync(process.env.SMOLCODER_CONFIG, "{}"));
test.after(() => {
  for (const d of tmpdirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

const { Session } = require("../dist/session");
const { WebHub } = require("../dist/web/hub");
const { makeTui, DOWN } = require("./tui-harness");
require("../dist/tui/theme").setTheme({ ascii: false, color: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000, label = "condition") {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for " + label);
    await sleep(15);
  }
}

/** A fake Ollama. Each coding request takes the next step: a tool call or
 * text, held until release() when `hold` is set. Title requests answer at once. */
async function fakeOllama(model = "side:1b") {
  const chats = [];
  const steps = [];
  const held = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = body ? JSON.parse(body) : {};
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: model }] }));
      if (req.url === "/api/show") return res.end(JSON.stringify({ capabilities: ["completion", "tools"], model_info: { "x.context_length": 32768 } }));
      if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [{ name: model, model, context_length: 8192 }] }));
      if (req.url !== "/api/chat" || !json.messages?.length) return res.end("{}");
      res.setHeader("content-type", "application/x-ndjson");
      const done = { done: true, done_reason: "stop", prompt_eval_count: 50, eval_count: 3 };
      if (/You name coding sessions/.test(json.messages[0].content)) {
        return res.end(JSON.stringify({ message: { role: "assistant", content: "A test session" }, ...done }) + "\n");
      }
      chats.push(json);
      const step = steps.shift() ?? { text: "Done." };
      const message = step.tool
        ? { role: "assistant", content: "", tool_calls: [{ function: { name: step.tool.name, arguments: step.tool.args } }] }
        : { role: "assistant", content: step.text };
      const send = () => res.end(JSON.stringify({ message, ...done }) + "\n");
      if (step.hold) held.push(send);
      else send();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    model,
    base,
    chats,
    steps,
    chosen: { id: model, backend: "ollama", baseUrl: base, contextWindow: 8192, toolsSupported: true },
    release: () => held.shift()?.(),
    close: () => {
      while (held.length) held.shift()();
      server.closeAllConnections?.();
      return new Promise((r) => server.close(r));
    },
  };
}

const LIST = { tool: { name: "list_files", args: { path: "." } } };
/** Climbs out of the workspace: edit mode asks before running it. */
const OUTSIDE = { tool: { name: "run_command", args: { command: "echo hi > ../outside.txt" } } };

// ---- the session ----------------------------------------------------------------

function sideHost() {
  const opened = [];
  const lines = [];
  const ui = {
    slashCommands: [], getStatus: () => "", hintLeft: "", onModeCycle: null, onCancel: null, onExit: null,
    start() {}, close() {}, refresh() {},
    readInput: () => new Promise(() => {}),
    async select() { throw new Error("settings must use the side UI"); },
    async prompt() { return null; },
    token() {}, thinking() {}, toolCall() {}, toolResult() {}, turnEnd() {}, planUpdated() {}, resetResponse() {},
    println() {}, status(s) { lines.push(s); }, warn() {}, error() {}, startSpinner() {}, stopSpinner() {},
    async confirmCommand() { return "no"; },
    sideUI(name) {
      let open = null;
      return {
        select: (title, options) => new Promise((resolve) => {
          open = resolve;
          opened.push({ name, title, options, answer: resolve });
        }),
        prompt: async () => null,
        println() {}, status(s) { lines.push(s); }, warn() {}, error() {}, startSpinner() {}, stopSpinner() {}, refresh() {},
        cancel() { open?.(null); },
      };
    },
  };
  return { ui, opened, lines };
}

test("session: runSideCommand takes /mode, /effort, /models and /model, with or without a value; a new one supersedes an open one", async () => {
  const { ui, opened, lines } = sideHost();
  const session = new Session(ui, { workspace: tmpdir("smol-side-s-"), chosen: { id: "x:1b", backend: "ollama", baseUrl: "http://127.0.0.1:9", contextWindow: 8192, toolsSupported: true }, prefs: {}, cfg: {}, dataDir: tmpdir("smol-side-sd-") });
  assert.equal(typeof ui.onSideCommand, "function", "the session wires the hook");
  for (const line of ["hello", "/plan", "/compact", "/help", "/modes", "/efforts"]) assert.equal(session.runSideCommand(line), false, line);

  assert.equal(session.runSideCommand("/effort high"), true);
  assert.equal(session.effort, "high", "a value applies at once, no picker");
  assert.equal(ui.onSideCommand("/mode ro"), true);
  await until(() => session.agent.mode === "ro", 1000, "read-only");
  assert.equal(opened.length, 0);

  // A picker; then a newer command takes over: the open picker answers null.
  session.runSideCommand("/effort");
  assert.deepEqual(opened.map((o) => o.title), ["Reasoning effort"]);
  session.runSideCommand("/mode");
  await until(() => opened.length === 2, 1000, "the mode picker");
  assert.equal(opened[1].title, "Select mode");
  assert.equal(session.effort, "high", "the superseded picker changed nothing");
  opened[1].answer(2);
  await until(() => session.agent.mode === "bypass", 1000, "bypass");

  // The alias and /models next take the same path.
  let viaAlias = null;
  session["switchModel"] = async (sideUi) => { viaAlias = sideUi; };
  assert.equal(session.runSideCommand("/model"), true);
  await until(() => viaAlias, 1000, "switchModel");
  assert.notEqual(viaAlias, ui, "with the side UI, not the session's own");
  assert.equal(session.runSideCommand("/models next"), true);
  await until(() => lines.some((l) => /no other recent model yet/.test(l)), 1000, "/models next");
  assert.ok(!lines.some((l) => /applies from the next step/.test(l)), "no turn running: nothing to wait for");
});

// ---- the web hub ------------------------------------------------------------------

function post(hub, p, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: hub.port, method: "POST", path: p + "?k=" + hub.authToken, headers: { "content-type": "application/json" } },
      (res) => {
        let data = "";
        res.on("data", (d) => (data += d));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data || "{}") }));
      }
    );
    req.on("error", reject);
    req.end(JSON.stringify(body || {}));
  });
}

test("web: settings apply at once from idle and mid-turn, never queued, the phase untouched; a turn's approval still works beside a settings picker", async (t) => {
  const fake = await fakeOllama();
  t.after(() => fake.close());
  const dataDir = tmpdir("smol-side-web-");
  const ws = path.join(dataDir, "proj");
  fs.mkdirSync(ws);
  const hub = new WebHub({
    port: 0, prefs: {}, help: "h", version: "t", dataDir, quiet: true,
    factory: async (ui, workspace) => new Session(ui, { workspace, chosen: fake.chosen, prefs: {}, cfg: {}, dataDir }),
  });
  await hub.start();
  t.after(() => hub.close());
  const id = hub.openSession(ws);
  const status = () => hub.snapshot().workspaces.flatMap((w) => w.sessions).find((s) => s.id === id)?.status;
  await until(() => status() === "idle", 5000, "idle");
  const live = hub.live.get(id);
  const { channel: ch, session } = live;
  const sent = [];
  const send = hub.send.bind(hub);
  hub.send = (ev) => {
    sent.push(ev);
    send(ev);
  };
  const phases = [];
  const onPhase = ch.onPhase;
  ch.onPhase = (from, to) => {
    phases.push(to);
    onPhase(from, to);
  };
  const lastSelect = () => ch.replay.filter((e) => e.t === "select").pop();
  const lastNotice = () => sent.filter((e) => e.t === "notice" && e.sid === id).pop();
  const index = (sel, label) => sel.options.findIndex((o) => o.label === label);

  // From idle: the picker is up before the request returns; picking applies; no turn.
  assert.equal((await post(hub, "/msg", { sid: id, text: "/effort", via: "effort" })).status, 200);
  let sel = lastSelect();
  assert.ok(sel, "the picker opened at once");
  assert.equal(sel.via, "effort");
  assert.equal(sel.title, "Reasoning effort");
  assert.equal(status(), "idle", "not 'Needs you' for opening a picker");
  await post(hub, "/select", { sid: id, id: sel.id, index: index(sel, "off") });
  await until(() => session.effort === "off", 2000, "effort off");
  assert.equal(sent.filter((e) => e.t === "state" && e.sid === id).pop().s.effort, "off", "a state event refreshes the chips");
  assert.ok(ch.replay.some((e) => e.t === "line" && e.s === "· effort off"), "between turns the usual line");
  assert.deepEqual(phases, [], "no busy, no waiting, no turn");
  assert.equal(live.meta.lastTurnEndedAt, undefined, "not counted as a turn");
  assert.ok(!ch.replay.some((e) => e.t === "user"), "no message bubble");

  // Mid-turn: the turn's first request is held.
  fake.steps.push({ ...LIST, hold: true });
  await post(hub, "/msg", { sid: id, text: "list the files" });
  await until(() => fake.chats.length === 1, 5000, "the turn's first request");
  assert.equal(fake.chats[0].think, false, "sent with effort off");
  assert.equal(status(), "busy");
  phases.length = 0;

  await post(hub, "/msg", { sid: id, text: "/effort", via: "effort" });
  sel = lastSelect();
  assert.equal(sel.title, "Reasoning effort");
  assert.equal(sel.via, "effort");
  assert.deepEqual(ch.queued(), [], "not queued");
  assert.deepEqual(ch.stateEvent().s.queued, []);
  assert.ok(!ch.replay.some((e) => e.t === "user" && e.s.startsWith("/")), "no bubble");
  assert.equal(status(), "busy");
  await post(hub, "/select", { sid: id, id: sel.id, index: index(sel, "low") });
  await until(() => session.effort === "low", 2000, "effort low");
  assert.match(ch.stateEvent().s.effort, /^low/, "the state says so while the turn runs");
  assert.equal(status(), "busy");
  assert.equal(fake.chats.length, 1, "the request in flight was not interrupted");
  assert.match(lastNotice().s, /^effort low.* · applies from the next step$/);
  assert.ok(!ch.replay.some((e) => /applies from the next step/.test(e.s ?? "")), "a toast, not a transcript line");

  // Typed with a value: at once. The alias too.
  await post(hub, "/msg", { sid: id, text: "/effort high" });
  await until(() => session.effort === "high", 2000, "effort high");
  await post(hub, "/msg", { sid: id, text: "/model next" });
  await until(() => /no other recent model yet/.test(lastNotice()?.s ?? ""), 2000, "/model next");
  assert.deepEqual(ch.queued(), []);
  assert.deepEqual(phases, [], "busy throughout");

  // The next request carries the new effort.
  fake.release();
  await until(() => fake.chats.length === 2, 5000, "the next request");
  assert.equal(fake.chats[1].think, true, "high, from the next step");
  await until(() => status() === "idle", 5000, "turn over");

  // A turn's approval while a settings picker is open: both work, independently.
  phases.length = 0;
  fake.steps.push({ ...OUTSIDE, hold: true });
  await post(hub, "/msg", { sid: id, text: "write outside" });
  await until(() => fake.chats.length === 3, 5000, "turn two");
  await post(hub, "/msg", { sid: id, text: "/mode" });
  const modeSel = lastSelect();
  assert.equal(modeSel.via, "mode");
  fake.release();
  const confirm = await until(() => ch.replay.find((e) => e.t === "confirm"), 5000, "the approval");
  assert.equal(status(), "waiting");
  await post(hub, "/select", { sid: id, id: modeSel.id, index: 0 });
  await until(() => session.agent.mode === "ro", 2000, "read-only");
  assert.equal(status(), "waiting", "a settings answer does not resume the turn");
  assert.ok(!ch.replay.some((e) => e.t === "answered" && e.id === confirm.id), "the approval is still open");
  await post(hub, "/confirm", { sid: id, id: confirm.id, answer: "no" });
  await until(() => status() === "idle", 5000, "turn two over");
  assert.ok(ch.replay.some((e) => e.t === "line" && e.s === "no — echo hi > ../outside.txt"));
  assert.ok(!fs.existsSync(path.join(dataDir, "outside.txt")), "denied, never ran");
  assert.deepEqual(phases, ["busy", "waiting", "busy", "idle"], "only the turn moved the phase");
});

// ---- the terminal UI -----------------------------------------------------------------

async function tuiSession(t, fake, opts = {}) {
  const tt = makeTui({ cols: opts.cols ?? 100, rows: opts.rows ?? 32 });
  const session = new Session(tt.tui, { workspace: tmpdir("smol-side-tui-"), chosen: fake.chosen, prefs: {}, cfg: {}, dataDir: tmpdir("smol-side-td-") });
  t.after(() => session.shutdown());
  void session.run();
  const state = () => tt.tui["state"];
  await until(() => state() === "idle", 3000, "the prompt");
  const shows = (s) => {
    tt.flush();
    return tt.has(s);
  };
  return { tt, session, state, shows };
}

test("tui: mid-turn /effort opens its picker (not 'Queued'), shift+tab and F2 work, the turn goes on with the new settings", async (t) => {
  const fake = await fakeOllama();
  t.after(() => fake.close());
  const { tt, session, state, shows } = await tuiSession(t, fake);

  fake.steps.push({ ...LIST, hold: true });
  tt.keys("list the files\r");
  await until(() => fake.chats.length === 1, 5000, "the turn's first request");
  assert.equal(fake.chats[0].think, undefined, "default effort");
  assert.equal(state(), "hidden");

  tt.keys("/effort\r");
  assert.ok(shows("Reasoning effort"), "the picker is up while the turn runs");
  assert.ok(!shows("Queued"), "not queued");
  tt.keys(DOWN + DOWN + "\r"); // default → off → low
  await until(() => session.effort === "low", 2000, "effort low");
  assert.equal(state(), "hidden", "back to the running turn");
  assert.ok(shows("effort low"), "a toast says so");

  tt.keys("\x1b[Z"); // shift+tab
  assert.equal(session.agent.mode, "bypass", "shift+tab cycles the mode mid-turn");
  tt.keys("\x1bOQ"); // F2
  await until(() => shows("no other recent model yet"), 2000, "F2 → /models next");
  assert.ok(!shows("Queued"));
  assert.equal(fake.chats.length, 1, "nothing interrupted the request in flight");

  fake.release();
  await until(() => fake.chats.length === 2, 5000, "the next request");
  assert.equal(fake.chats[1].think, true, "low → thinking on, from the next step");
  await until(() => state() === "idle", 5000, "turn over");

  // From idle: the picker closes back to the prompt, and it is not a message.
  tt.keys("/effort\r");
  assert.ok(shows("Reasoning effort"));
  tt.keys(DOWN + DOWN + "\r"); // low → medium → high
  await until(() => session.effort === "high", 2000, "effort high");
  assert.equal(state(), "idle", "back at the prompt");
  assert.equal(fake.chats.length, 2, "no turn ran for it");
  tt.keys("thanks\r");
  await until(() => fake.chats.length === 3, 5000, "a message still sends");
  await until(() => state() === "idle", 5000, "idle again");
});

test("tui: a turn's approval takes over from an open settings picker; a turn that ends under one returns to the prompt", async (t) => {
  const fake = await fakeOllama();
  t.after(() => fake.close());
  const { tt, session, state, shows } = await tuiSession(t, fake);

  fake.steps.push({ ...OUTSIDE, hold: true });
  tt.keys("write outside\r");
  await until(() => fake.chats.length === 1, 5000, "the turn");
  tt.keys("/mode\r");
  assert.ok(shows("Select mode"));
  fake.release();
  await until(() => shows("Allow this command?"), 5000, "the approval");
  assert.ok(!shows("Select mode"), "the settings picker gave way");
  assert.equal(state(), "confirm");
  tt.keys("n");
  await until(() => state() === "idle", 5000, "turn over");
  assert.equal(session.agent.mode, "edit", "the dropped picker changed nothing");
  assert.ok(!fs.existsSync(path.join(session.workspace, "..", "outside.txt")), "denied, never ran");

  // The alias opens its picker over a running turn; the turn ends under it.
  let picked;
  session["switchModel"] = async (ui) => {
    picked = await ui.select("Select model", [{ label: fake.model, current: true }, { label: "other:2b" }]);
  };
  fake.steps.push({ text: "Short answer.", hold: true });
  tt.keys("quick one\r");
  await until(() => fake.chats.length === 3, 5000, "turn two");
  tt.keys("/model\r");
  assert.ok(shows("other:2b"), "/model opens the model picker mid-turn");
  fake.release();
  await until(() => tt.tui["submitResolve"], 5000, "the turn finished");
  assert.equal(state(), "select", "the picker stays up");
  tt.keys(DOWN + "\r");
  await until(() => picked === 1, 2000, "picked");
  assert.equal(state(), "idle", "and closes back to the prompt");
  tt.keys("more\r");
  await until(() => fake.chats.length === 4, 5000, "the prompt works");
});
