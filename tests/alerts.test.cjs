const assert = require("node:assert/strict");
const { test } = require("node:test");

// Run the actual Worker entry point with in-memory bindings; no network or email.
const worker = require("../worker/src/index.ts").default;
const targets = require("../config/targets.json");
const retryKey = "alert-delivery:retry";
const receiptKey = "alert-delivery:accepted";
const target = targets[0];
const minute = 60_000;

function setup(t) {
  const stored = new Map();
  const logs = [];
  const messages = [];
  let now = Date.UTC(2026, 11, 31, 12);
  const statuses = new Map([[target.url, 503]]);
  let sendError = null;
  let failedPut = null;
  let mutations = new Set();
  const mutationViolations = [];
  function markMutation(key) {
    if (mutations.has(key)) {
      mutationViolations.push(key);
      throw new Error(`KV permits only one mutation per key per cron: ${key}`);
    }
    mutations.add(key);
  }
  const env = {
    ALERT_FROM: "warden@experiencewhimsy.com",
    ALERT_TO: "alerts@experiencewhimsy.com",
    LATENCY_THRESHOLD_MS: "100000",
    STATUS: {
      async get(key) { return stored.has(key) ? JSON.parse(stored.get(key)) : null; },
      async put(key, value) {
        if (failedPut?.(key, value)) throw new Error("KV unavailable");
        markMutation(key);
        stored.set(key, value);
      },
      async delete(key) { markMutation(key); stored.delete(key); },
    },
    ALERT_EMAIL: {
      async send(message) {
        messages.push(message);
        if (sendError) throw sendError;
        return { messageId: `accepted-${messages.length}` };
      },
    },
  };
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (url) => new Response(null, { status: statuses.get(url) ?? 200 }));
  t.mock.method(console, "log", (line) => logs.push(JSON.parse(line)));
  t.mock.method(console, "error", (line) => logs.push(JSON.parse(line)));
  return {
    stored, logs, messages, env,
    advance(minutes) { now += minutes * minute; },
    setStatus(value, url = target.url) { statuses.set(url, value); },
    rejectSend(error) { sendError = error; },
    failPut(predicate) { failedPut = predicate; },
    read(key) { return stored.has(key) ? JSON.parse(stored.get(key)) : null; },
    async collect() {
      mutations = new Set();
      let pending;
      await worker.scheduled({}, env, { waitUntil(promise) { pending = promise; } });
      assert.ok(pending, "scheduled handler registered collection");
      await pending;
      assert.deepEqual(mutationViolations, [], "no repeated KV-key mutations in a cron, including caught errors");
    },
  };
}

test("mail rejection preserves the health snapshot and pending state without rejecting the cron", async (t) => {
  const app = setup(t);
  app.rejectSend(Object.assign(new Error("Destination not verified"), { code: "RECIPIENT_UNVERIFIED" }));
  await app.collect();
  assert.equal(app.read("status:latest").results.length, targets.length);
  assert.equal(app.read("status:latest").results.find(({ id }) => id === target.id).healthy, false);
  assert.equal(app.read(`alert:${target.id}`), null);
  assert.equal(app.read(receiptKey), null);
  assert.equal(app.read(retryKey).attempts, 1);
  assert.deepEqual(app.read(retryKey).issues, [{ id: target.id, kind: "down" }]);
  assert.ok(app.logs.some((log) => log.code === "ALERT_EMAIL_SEND_FAILED" && log.errorCode === "RECIPIENT_UNVERIFIED"));
  assert.ok(app.logs.some((log) => log.message === "health checks complete"));
});

test("retries back off across cron runs, recover, and suppress repeated accepted alerts", async (t) => {
  const app = setup(t);
  app.rejectSend(new Error("Mail unavailable"));
  await app.collect();
  app.advance(5);
  await app.collect();
  assert.equal(app.messages.length, 1);
  app.advance(10);
  await app.collect();
  assert.equal(app.messages.length, 2);
  assert.equal(app.read(retryKey).attempts, 2);
  app.advance(15);
  await app.collect();
  assert.equal(app.messages.length, 2);
  app.advance(15);
  app.rejectSend(null);
  await app.collect();
  assert.equal(app.messages.length, 3);
  assert.equal(app.read(`alert:${target.id}`).kind, "down");
  assert.equal(app.read(receiptKey).attemptId, app.read(retryKey).attemptId);
  app.advance(360);
  await app.collect();
  assert.equal(app.messages.length, 3);
  assert.equal(app.read(retryKey), null);
  app.setStatus(200);
  await app.collect();
  assert.equal(app.read(`alert:${target.id}`), null);
  app.setStatus(503);
  await app.collect();
  assert.equal(app.messages.length, 4, "a new incident sends after recovery");
});

test("backoff is capped at six hours and recovered unsent incidents clear pending delivery", async (t) => {
  const app = setup(t);
  app.rejectSend(new Error("Mail unavailable"));
  for (const delay of [15, 30, 60, 120, 240, 360, 360]) {
    const started = Date.now();
    await app.collect();
    assert.equal(app.read(retryKey).nextAttemptAt - started, delay * minute);
    app.advance(delay);
  }
  const attempts = app.messages.length;
  app.setStatus(200);
  await app.collect();
  assert.equal(app.read(retryKey), null);
  assert.equal(app.messages.length, attempts);
  app.setStatus(503);
  app.rejectSend(null);
  await app.collect();
  assert.equal(app.messages.length, attempts + 1);
});

test("an accepted receipt repairs interrupted target writes without sending duplicate mail", async (t) => {
  const app = setup(t);
  app.failPut((key) => key === `alert:${target.id}`);
  await app.collect();
  assert.equal(app.messages.length, 1);
  assert.ok(app.read(receiptKey));
  assert.ok(app.logs.some((log) => log.code === "ALERT_STATE_WRITE_FAILED" && log.accepted));
  assert.ok(!app.logs.some((log) => log.code === "ALERT_EMAIL_SEND_FAILED"));
  app.advance(5);
  await app.collect();
  assert.equal(app.messages.length, 1, "an unrepaired receipt still suppresses mail");
  app.failPut(null);
  app.advance(5);
  await app.collect();
  assert.equal(app.messages.length, 1);
  assert.equal(app.read(`alert:${target.id}`).kind, "down");
  assert.equal(app.read(retryKey), null);
});

test("receipt failure falls back to target markers and is not logged as mail rejection", async (t) => {
  const app = setup(t);
  app.failPut((key) => key === receiptKey);
  await app.collect();
  assert.ok(app.logs.some((log) => log.code === "ALERT_RECEIPT_WRITE_FAILED" && log.accepted));
  assert.ok(!app.logs.some((log) => log.code === "ALERT_EMAIL_SEND_FAILED"));
  assert.equal(app.read(`alert:${target.id}`).kind, "down");
  await app.collect();
  assert.equal(app.messages.length, 1);
});

test("a recovered incident with an incomplete receipt is cleared without restoring its marker", async (t) => {
  const app = setup(t);
  app.failPut((key) => key === `alert:${target.id}`);
  await app.collect();
  app.failPut(null);
  app.setStatus(200);
  app.advance(5);
  await app.collect();
  assert.equal(app.read(receiptKey), null);
  assert.equal(app.read(retryKey), null);
  assert.equal(app.read(`alert:${target.id}`), null);
  assert.equal(app.messages.length, 1);
  app.setStatus(503);
  app.advance(5);
  await app.collect();
  assert.equal(app.messages.length, 2, "the stale receipt cannot suppress a new incident");
});

test("an incident-kind change repairs no obsolete marker and sends the new alert immediately", async (t) => {
  const app = setup(t);
  app.failPut((key) => key === `alert:${target.id}`);
  await app.collect();
  app.failPut(null);
  app.setStatus(200);
  app.env.LATENCY_THRESHOLD_MS = "-1";
  app.advance(5);
  await app.collect();
  assert.equal(app.read(`alert:${target.id}`).kind, "latency");
  assert.equal(app.messages.length, 2, "accepted-send retry state must not delay a new kind of incident");
});

test("receipt repair and a new service alert can share a run without duplicate writes or mail", async (t) => {
  const app = setup(t);
  app.failPut((key) => key === `alert:${target.id}`);
  await app.collect();
  app.failPut(null);
  app.setStatus(503, targets[1].url);
  app.advance(5);
  await app.collect();
  assert.equal(app.messages.length, 2);
  assert.ok(app.messages[1].text.includes(targets[1].name));
  assert.ok(!app.messages[1].text.includes(`${target.name}:`));
  assert.equal(app.read(`alert:${target.id}`).kind, "down");
  assert.equal(app.read(`alert:${targets[1].id}`).kind, "down");
});

test("alert storage failures do not reject collection; snapshot write failures do", async (t) => {
  const app = setup(t);
  app.failPut((key) => key === retryKey);
  await app.collect();
  assert.equal(app.messages.length, 0, "do not send when the pending record cannot be saved");
  assert.ok(app.read("status:latest"));
  assert.ok(app.logs.some((log) => log.code === "ALERT_PROCESSING_FAILED"));
  app.failPut((key) => key === "status:latest");
  await assert.rejects(app.collect(), /KV unavailable/);
});

test("an environment without the email binding collects status without attempting alerts", async (t) => {
  const app = setup(t);
  delete app.env.ALERT_EMAIL;
  await app.collect();
  assert.ok(app.read("status:latest"));
  assert.equal(app.messages.length, 0);
  assert.deepEqual([...app.stored.keys()], ["status:latest"]);
  assert.ok(app.logs.some((log) => log.message === "monitor alerts disabled for this environment"));
});
