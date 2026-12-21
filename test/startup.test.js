/**
 * startup.test.js
 *
 * Spawns the real bridge (src/index.js) and checks how it starts:
 *  - with nothing configured — a fresh add-on install, without a token, a
 *    MyRide login or a tenant ID — it serves the status page and waits for a
 *    token instead of exiting;
 *  - with a MyRide email and password that Cognito rejects, it signs in once,
 *    then idles with the status page up instead of retrying or exiting;
 *  - when MyRide doesn't offer email and password sign-in at all, it says so
 *    rather than asking for a corrected password;
 *  - either way, with a broker set it connects to MQTT before signing in, so Home
 *    Assistant sees the credentials sensor ON instead of an offline bridge
 *    (test/fixtures/fake-mqtt-broker.js records what it publishes);
 *  - with credentials but no broker, it exits before signing in.
 */

"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { startFakeBroker } = require("./fixtures/fake-mqtt-broker");

const ROOT = path.join(__dirname, "..");
// index.js loads ../.env for any var not already set; a developer's .env with a
// token would start the real bridge.
const hasDotEnv = fs.existsSync(path.join(ROOT, ".env"));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Start the bridge with nothing configured beyond `extraEnv`, and wait until its
 * output includes `readyText` (or it exits).
 */
async function startBridge({ extraEnv = {}, nodeArgs = [], readyText }) {
  const port = await freePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "myride-startup-"));
  const env = { ...process.env };
  for (const key of [
    "MYRIDE_REFRESH_TOKEN", "MYRIDE_ACCESS_TOKEN", "MYRIDE_TENANT_ID", "MYRIDE_EMAIL",
    "MYRIDE_PASSWORD", "SIMULATE", "SUPERVISOR_TOKEN", "MQTT_BROKER",
  ]) {
    delete env[key];
  }
  Object.assign(env, {
    API_PORT: String(port),
    TOKEN_FILE: path.join(tmpDir, "refresh_token"),
    ...extraEnv,
  });
  const bridge = { port, tmpDir, output: "", exitCode: null };
  bridge.child = spawn(process.execPath, [...nodeArgs, path.join(ROOT, "src/index.js")], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  bridge.child.stdout.on("data", (d) => { bridge.output += d; });
  bridge.child.stderr.on("data", (d) => { bridge.output += d; });
  bridge.child.on("exit", (code) => { bridge.exitCode = code; });

  const deadline = Date.now() + 10_000;
  while (!bridge.output.includes(readyText) && bridge.exitCode === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return bridge;
}

async function stopBridge(bridge) {
  if (bridge.exitCode === null) {
    const exited = new Promise((r) => bridge.child.once("exit", r));
    bridge.child.kill("SIGTERM");
    await exited;
  }
  fs.rmSync(bridge.tmpDir, { recursive: true, force: true });
}

/** Wait until the broker has received `payload` on `topic`; returns that publish. */
async function waitForPublish(broker, topic, payload) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const found = broker.published.find((p) => p.topic === topic && p.payload === payload);
    if (found || Date.now() > deadline) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Assert the bridge told Home Assistant it is online with a credentials problem. */
async function assertCredentialsProblemPublished(broker) {
  const online = await waitForPublish(broker, "myride/bridge/connection", "online");
  assert.ok(online, `no "online" status; published: ${JSON.stringify(broker.published)}`);
  assert.ok(await waitForPublish(broker, "myride/bridge/position_stream", "None"));
  const discovery = broker.published.find((p) => p.topic === "homeassistant/binary_sensor/myride_bridge_credentials/config");
  assert.equal(JSON.parse(discovery.payload).availability.topic, online.topic);
  assert.equal(online.retain, true);
  // Replay over a prior healthy run. Legacy student configs only know bridge/status.
  const retained = new Map([
    ["myride/bridge/status", "online"],
    ["myride/bridge/position_stream", "ON"],
    ["myride/student/123/feed_live", "ON"],
  ]);
  for (const { topic, payload, retain } of broker.published) {
    if (retain) retained.set(topic, payload);
    if (topic === online.topic) assert.equal(retained.get("myride/bridge/status"), "offline");
    if (retained.get("myride/student/123/feed_live") === "ON" && topic === "myride/bridge/status") {
      assert.equal(payload, "offline", "stale feed became available");
    }
  }
  assert.equal(retained.get("myride/bridge/position_stream"), "None");
  const problem = await waitForPublish(broker, "myride/bridge/credentials", "ON");
  assert.ok(problem, `credentials sensor not ON; published: ${JSON.stringify(broker.published)}`);
  assert.equal(problem.retain, true);
  assert.ok(
    !broker.published.some((p) => p.topic === "myride/bridge/credentials" && p.payload === "OFF"),
    "credentials sensor must not read OK"
  );
}

async function getStatus(bridge) {
  const res = await fetch(`http://127.0.0.1:${bridge.port}/status`);
  assert.equal(res.status, 200);
  return res.json();
}

describe("startup with no token", { skip: hasDotEnv && "a .env file is present" }, () => {
  let bridge;

  before(async () => {
    bridge = await startBridge({ readyText: "Waiting for a refresh token" });
  });

  after(() => stopBridge(bridge));

  it("stays running and waits for a token", () => {
    assert.equal(bridge.exitCode, null, `bridge exited early:\n${bridge.output}`);
    assert.ok(bridge.output.includes("No MyRide credentials configured"), bridge.output);
    assert.ok(bridge.output.includes("Waiting for a refresh token"), bridge.output);
  });

  it("serves the status page", async () => {
    const res = await fetch(`http://127.0.0.1:${bridge.port}/`);
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes('id="token-form"'));
  });

  it("reports the missing token in /status", async () => {
    const status = await getStatus(bridge);
    assert.equal(status.tokenMissing, true);
    assert.equal(status.tokenExpired, false);
    assert.equal(status.login, null);
    assert.equal(status.signalrConnected, false);
    assert.equal(status.mqttConnected, false);
  });

  it("shuts down cleanly on SIGTERM", async () => {
    assert.equal(bridge.exitCode, null, "bridge already exited");
    const exited = new Promise((r) => bridge.child.once("exit", r));
    bridge.child.kill("SIGTERM");
    assert.equal(await exited, 0);
    bridge.exitCode = 0;
  });
});

describe("startup with a rejected MyRide password", { skip: hasDotEnv && "a .env file is present" }, () => {
  let bridge;
  let broker;

  before(async () => {
    broker = await startFakeBroker();
    bridge = await startBridge({
      // Answers every Cognito call with "Incorrect username or password."
      nodeArgs: ["--require", path.join(__dirname, "fixtures", "cognito-rejects-login.js")],
      extraEnv: {
        MYRIDE_EMAIL: "parent@example.com", MYRIDE_PASSWORD: "wrong",
        MQTT_BROKER: "127.0.0.1", MQTT_PORT: String(broker.port),
      },
      readyText: "[Bridge] Idling",
    });
  });

  after(async () => {
    await stopBridge(bridge);
    await broker.close();
  });

  it("tells Home Assistant the credentials have a problem", async () => {
    await assertCredentialsProblemPublished(broker);
    assert.ok(bridge.output.includes("MQTT stays connected"), bridge.output);
  });

  it("asks for the email and password to be corrected", () => {
    assert.ok(bridge.output.includes("To fix: correct MYRIDE_EMAIL / MYRIDE_PASSWORD"), bridge.output);
    assert.ok(bridge.output.includes("[Bridge] Idling — fix the MyRide email and password"), bridge.output);
  });

  it("tries the password once, then idles instead of exiting", () => {
    assert.equal(bridge.exitCode, null, `bridge exited early:\n${bridge.output}`);
    assert.ok(bridge.output.includes("Signing in to MyRide as parent@example.com"), bridge.output);
    assert.equal(bridge.output.match(/\[fake-cognito\] USER_PASSWORD_AUTH/g)?.length, 1, bridge.output);
    assert.ok(bridge.output.includes("MyRide rejected the email and password"), bridge.output);
    assert.ok(!bridge.output.includes("wrong"), "the password must not be logged");
  });

  it("reports the rejection in /status without the email", async () => {
    const status = await getStatus(bridge);
    assert.equal(status.tokenMissing, false);
    assert.equal(status.tokenExpired, true);
    assert.match(status.login.rejected, /Incorrect username or password/);
    assert.ok(!JSON.stringify(status).includes("parent@example.com"));
  });

  it("gives the status page the rejection's time and an event", async () => {
    const status = await getStatus(bridge);
    assert.equal(status.runtime, "standalone");
    assert.equal(status.signIn.method, "password");
    assert.ok(Date.parse(status.signIn.rejectedAt) > 0);
    const rejection = status.events.find((e) => e.marker === "!");
    assert.equal(rejection.level, "error");
    assert.match(rejection.message, /rejected the email and password/);
    assert.ok(status.events.some((e) => e.marker === "S"));
  });

  it("doesn't sign in again while idle", async () => {
    await new Promise((r) => setTimeout(r, 300));
    await getStatus(bridge);
    assert.equal(bridge.output.match(/\[fake-cognito\] USER_PASSWORD_AUTH/g)?.length, 1, bridge.output);
  });
});

describe("startup when MyRide doesn't accept email and password sign-in", { skip: hasDotEnv && "a .env file is present" }, () => {
  let bridge;
  let broker;

  before(async () => {
    broker = await startFakeBroker();
    bridge = await startBridge({
      // Answers every Cognito call with "USER_PASSWORD_AUTH flow not enabled for this client".
      nodeArgs: ["--require", path.join(__dirname, "fixtures", "cognito-rejects-login.js")],
      extraEnv: {
        FAKE_COGNITO_REJECTION: "flow-disabled",
        MYRIDE_EMAIL: "parent@example.com", MYRIDE_PASSWORD: "fine",
        MQTT_BROKER: "127.0.0.1", MQTT_PORT: String(broker.port),
      },
      readyText: "[Bridge] Idling",
    });
  });

  after(async () => {
    await stopBridge(bridge);
    await broker.close();
  });

  it("tries once, then asks for a refresh token instead of a corrected password", () => {
    assert.equal(bridge.exitCode, null, `bridge exited early:\n${bridge.output}`);
    assert.equal(bridge.output.match(/\[fake-cognito\] USER_PASSWORD_AUTH/g)?.length, 1, bridge.output);
    assert.ok(bridge.output.includes("MyRide doesn't accept email and password sign-in"), bridge.output);
    assert.ok(bridge.output.includes("not a problem with your email or password"), bridge.output);
    assert.ok(!bridge.output.includes("To fix: correct"), bridge.output);
    assert.ok(bridge.output.includes("[Bridge] Idling — submit a new refresh token"), bridge.output);
  });

  it("reports it in /status", async () => {
    const status = await getStatus(bridge);
    assert.equal(status.tokenExpired, true);
    assert.equal(status.login.flowDisabled, true);
    assert.match(status.login.rejected, /flow not enabled/);
    const rejection = status.events.find((e) => e.marker === "!");
    assert.match(rejection.message, /doesn't accept email and password sign-in/);
  });

  it("tells Home Assistant the credentials have a problem", async () => {
    await assertCredentialsProblemPublished(broker);
  });
});

describe("token recovery", { skip: hasDotEnv && "a .env file is present" }, () => {
  it("starts tracking after sign-in and clears the prior session date on token replacement", async (t) => {
    const broker = await startFakeBroker();
    const bridge = await startBridge({
      nodeArgs: ["--require", path.join(__dirname, "fixtures", "fake-myride-session.js")],
      extraEnv: {
        MYRIDE_TENANT_ID: "11111111-1111-1111-1111-111111111111",
        MQTT_BROKER: "127.0.0.1", MQTT_PORT: String(broker.port),
      },
      readyText: "Waiting for a refresh token",
    });
    t.after(async () => {
      await stopBridge(bridge);
      await broker.close();
    });
    async function submit(body) {
      const res = await fetch(`http://127.0.0.1:${bridge.port}/token`, { method: "POST", body });
      assert.equal(res.status, 200, await res.text());
      return (await getStatus(bridge)).signIn.sessionStartedAt;
    }
    assert.equal(await submit("dated"), new Date(1700000000000).toISOString());
    assert.ok(await waitForPublish(broker, "myride/bridge/status", "online"), bridge.output);
    assert.equal(await submit("undated"), null);
  });
});

describe("startup with no token and a broker", { skip: hasDotEnv && "a .env file is present" }, () => {
  let bridge;
  let broker;

  before(async () => {
    broker = await startFakeBroker();
    bridge = await startBridge({
      extraEnv: { MQTT_BROKER: "127.0.0.1", MQTT_PORT: String(broker.port) },
      readyText: "Waiting for a refresh token",
    });
  });

  after(async () => {
    await stopBridge(bridge);
    await broker.close();
  });

  it("tells Home Assistant the credentials have a problem while it waits", async () => {
    assert.equal(bridge.exitCode, null, `bridge exited early:\n${bridge.output}`);
    await assertCredentialsProblemPublished(broker);
    const status = await getStatus(bridge);
    assert.equal(status.mqttConnected, true);
    assert.equal(status.homeAssistant.credentialsProblem, true);
  });
});

describe("startup with credentials but no broker", { skip: hasDotEnv && "a .env file is present" }, () => {
  let bridge;

  before(async () => {
    bridge = await startBridge({
      nodeArgs: ["--require", path.join(__dirname, "fixtures", "cognito-rejects-login.js")],
      extraEnv: { MYRIDE_EMAIL: "parent@example.com", MYRIDE_PASSWORD: "pw" },
      readyText: "No MQTT broker set",
    });
    // The bridge exits right after printing it.
    const deadline = Date.now() + 5_000;
    while (bridge.exitCode === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  });

  after(() => stopBridge(bridge));

  it("exits before signing in, naming the missing setting", () => {
    assert.equal(bridge.exitCode, 1, bridge.output);
    assert.ok(bridge.output.includes("Set MQTT_BROKER"), bridge.output);
    assert.ok(!bridge.output.includes("[fake-cognito]"), "must not sign in without a broker");
  });
});
