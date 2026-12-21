const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

// Mock mqtt module before requiring MqttBridge
const publishCalls = [];
const subscribeCalls = [];
const onHandlers = {};
let endCallback;
let will;

const fakeMqttClient = {
  publish(...args) {
    publishCalls.push(args);
  },
  subscribe(topic) {
    subscribeCalls.push(topic);
  },
  on(event, handler) {
    onHandlers[event] = handler;
  },
  end(force, opts, cb) {
    endCallback = cb;
    if (cb) cb();
  },
};

// Intercept require("mqtt")
const Module = require("module");
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  if (request === "mqtt") return "mqtt";
  return originalResolve.call(this, request, parent, ...rest);
};
require.cache["mqtt"] = {
  id: "mqtt",
  filename: "mqtt",
  loaded: true,
  exports: {
    connect: (_, options) => { will = options.will; return fakeMqttClient; },
  },
};

const { MqttBridge, PER_FIX_EXPIRE_AFTER } = require("../src/mqtt-bridge");
const { describeStudents } = require("../src/status");
const StatusModel = require("../public/status-model");

describe("MqttBridge", () => {
  let bridge;

  beforeEach(() => {
    publishCalls.length = 0;

    // Suppress console.log during tests
    bridge = new MqttBridge({
      broker: "mqtt://localhost",
      port: 1883,
      username: "user",
      password: "pass",
      topicPrefix: "myride",
    });
  });

  describe("_sanitizeId()", () => {
    it("lowercases and replaces spaces with underscores", () => {
      assert.equal(bridge._sanitizeId("BUS 042"), "bus_042");
    });

    it("collapses multiple spaces into one underscore", () => {
      assert.equal(bridge._sanitizeId("BUS  123"), "bus_123");
    });

    it("handles already lowercase", () => {
      assert.equal(bridge._sanitizeId("bus_001"), "bus_001");
    });

    it("handles mixed case with spaces", () => {
      assert.equal(bridge._sanitizeId("School Bus A"), "school_bus_a");
    });
  });

  describe("clearBusDiscovery()", () => {
    it("publishes empty retained payloads to the 4 legacy bus topics", () => {
      publishCalls.length = 0;
      bridge.clearBusDiscovery("BUS 042");

      const topics = publishCalls.map((c) => c[0]);
      assert.ok(topics.includes("homeassistant/device_tracker/myride_bus_042/config"));
      assert.ok(topics.includes("homeassistant/sensor/myride_bus_042_speed/config"));
      assert.ok(topics.includes("homeassistant/sensor/myride_bus_042_heading/config"));
      assert.ok(topics.includes("homeassistant/binary_sensor/myride_bus_042_moving/config"));

      for (const call of publishCalls) {
        assert.equal(call[1], "", "payload must be empty to delete the entity");
        assert.deepEqual(call[2], { retain: true });
      }
    });

    it("skips when assetUniqueId is falsy", () => {
      publishCalls.length = 0;
      bridge.clearBusDiscovery(null);
      assert.equal(publishCalls.length, 0);
    });
  });

  describe("publishCredentialStatusDiscovery()", () => {
    it("publishes discovery config for credentials sensor", () => {
      publishCalls.length = 0;
      bridge.publishCredentialStatusDiscovery();

      assert.equal(publishCalls.length, 1);
      assert.equal(publishCalls[0][0], "homeassistant/binary_sensor/myride_bridge_credentials/config");
      const payload = JSON.parse(publishCalls[0][1]);
      assert.equal(payload.device_class, "problem");
      assert.equal(payload.unique_id, "myride_bridge_credentials");
    });
  });

  describe("stream health (position_stream / last_frame_received)", () => {
    const topicCalls = (topic) => publishCalls.filter((c) => c[0] === topic);
    const T = Date.parse("2026-10-26T12:00:00Z");
    const status = (overrides = {}) => ({
      expected: true,
      live: true,
      lastWatchedFrameMs: T,
      connectedSinceMs: T - 60_000,
      connectionReason: "runs-changed",
      reconnects: 1,
      lastReconnectReason: "runs-changed",
      lastReconnectMs: T - 60_000,
      watchedBuses: ["BUS 042"],
      lastServerError: null,
      connectionId: "abc",
      framesLastHour: { total: 720, watched: 720 },
      ...overrides,
    });

    it("publishes retained diagnostic discovery for both entities on the bridge device", () => {
      bridge.publishStreamHealthDiscovery();
      const stream = topicCalls("homeassistant/binary_sensor/myride_bridge_position_stream/config");
      const frame = topicCalls("homeassistant/sensor/myride_bridge_last_frame_received/config");
      assert.equal(stream.length, 1);
      assert.equal(frame.length, 1);
      for (const [, payload, opts] of [stream[0], frame[0]]) {
        assert.equal(opts.retain, true);
        const cfg = JSON.parse(payload);
        assert.deepEqual(cfg.device.identifiers, ["myride_bridge"]);
        assert.equal(cfg.entity_category, "diagnostic");
        assert.equal(cfg.has_entity_name, true);
        assert.equal(cfg.origin.name, "myride-ha-bridge");
        assert.equal(cfg.availability_mode, "all");
        assert.deepEqual(cfg.availability.map((a) => a.topic), ["myride/bridge/connection", "myride/bridge/status"]);
      }
      const s = JSON.parse(stream[0][1]);
      assert.equal(s.unique_id, "myride_bridge_position_stream");
      assert.equal(s.name, "Position Stream");
      assert.equal(s.device_class, "connectivity");
      assert.equal(s.state_topic, "myride/bridge/position_stream");
      assert.equal(s.json_attributes_topic, "myride/bridge/position_stream/attributes");
      const f = JSON.parse(frame[0][1]);
      assert.equal(f.unique_id, "myride_bridge_last_frame_received");
      assert.equal(f.name, "Last Frame Received");
      assert.equal(f.device_class, "timestamp");
      assert.equal(f.state_topic, "myride/bridge/last_frame_received");
    });

    it("shares the device block with the credentials sensor", () => {
      bridge.publishCredentialStatusDiscovery();
      bridge.publishStreamHealthDiscovery();
      const cred = JSON.parse(topicCalls("homeassistant/binary_sensor/myride_bridge_credentials/config")[0][1]);
      const stream = JSON.parse(topicCalls("homeassistant/binary_sensor/myride_bridge_position_stream/config")[0][1]);
      assert.deepEqual(stream.device, cred.device);
      assert.deepEqual(stream.availability[0], cred.availability);
      assert.deepEqual(will, { topic: cred.availability.topic, payload: "offline", retain: true });
    });

    it("publishes position_stream ON / OFF / None, retained, on change only", () => {
      bridge.publishStreamHealth(status(), T, T);
      bridge.publishStreamHealth(status(), T, T + 1000);
      bridge.publishStreamHealth(status({ live: false }), T, T + 2000);
      bridge.publishStreamHealth(status({ live: false }), T, T + 3000);
      bridge.publishStreamHealth(status({ expected: false, live: false, watchedBuses: [] }), T, T + 4000);
      bridge.publishStreamHealth(status({ live: true }), T, T + 5000);
      const calls = topicCalls("myride/bridge/position_stream");
      assert.deepEqual(calls.map((c) => c[1]), ["ON", "OFF", "None", "ON"]);
      assert.ok(calls.every((c) => c[2].retain === true));
    });

    it("publishes attributes on each state change and otherwise at most once per 60 s", () => {
      bridge.publishStreamHealth(status(), T, T);
      bridge.publishStreamHealth(status(), T, T + 30_000);
      assert.equal(topicCalls("myride/bridge/position_stream/attributes").length, 1);
      bridge.publishStreamHealth(status({ live: false }), T, T + 31_000); // state change
      assert.equal(topicCalls("myride/bridge/position_stream/attributes").length, 2);
      bridge.publishStreamHealth(status({ live: false }), T, T + 91_000);
      const calls = topicCalls("myride/bridge/position_stream/attributes");
      assert.equal(calls.length, 3);
      const attrs = JSON.parse(calls[0][1]);
      assert.deepEqual(attrs, {
        connected_since: new Date(T - 60_000).toISOString(),
        connection_reason: "runs-changed",
        connection_id: "abc",
        reconnects: 1,
        last_reconnect_reason: "runs-changed",
        last_reconnect_at: new Date(T - 60_000).toISOString(),
        watched_buses: ["BUS 042"],
        last_server_error: null,
        frames_last_hour: { total: 720, watched: 720 },
      });
      assert.equal(calls[0][2].retain, true);
    });

    it("truncates server-error args in the attributes", () => {
      const big = "x".repeat(2000);
      bridge.publishStreamHealth(status({ lastServerError: { method: "errorcode", args: [big], atMs: T } }), T, T);
      const attrs = JSON.parse(topicCalls("myride/bridge/position_stream/attributes")[0][1]);
      assert.equal(attrs.last_server_error.method, "errorcode");
      assert.equal(attrs.last_server_error.at, new Date(T).toISOString());
      assert.ok(attrs.last_server_error.args.length <= 501);
    });

    it("publishes last_frame_received as the receipt time, None until the first frame, throttled to 60 s", () => {
      bridge.publishStreamHealth(status(), null, T);
      bridge.publishStreamHealth(status(), T + 5_000, T + 5_000); // within 60 s of the None publish
      bridge.publishStreamHealth(status(), T + 60_000, T + 60_000);
      bridge.publishStreamHealth(status(), T + 65_000, T + 65_000); // throttled
      bridge.publishStreamHealth(status(), T + 120_000, T + 120_000);
      bridge.publishStreamHealth(status(), T + 120_000, T + 200_000); // unchanged
      const calls = topicCalls("myride/bridge/last_frame_received");
      assert.deepEqual(calls.map((c) => c[1]), [
        "None",
        new Date(T + 60_000).toISOString(),
        new Date(T + 120_000).toISOString(),
      ]);
      assert.ok(calls.every((c) => c[2].retain === true));
    });
  });

  describe("publishCredentialStatus()", () => {
    it("publishes ON when expired=true", () => {
      publishCalls.length = 0;
      bridge.publishCredentialStatus(true);
      assert.equal(publishCalls[0][1], "ON");
    });

    it("publishes OFF when expired=false", () => {
      publishCalls.length = 0;
      bridge.publishCredentialStatus(false);
      assert.equal(publishCalls[0][1], "OFF");
    });

    it("publishes to correct topic", () => {
      publishCalls.length = 0;
      bridge.publishCredentialStatus(true);
      assert.equal(publishCalls[0][0], "myride/bridge/credentials");
    });
  });

  describe("publishStudent()", () => {
    const makeStudent = (overrides = {}) => ({
      uniqueId: "1234567",
      firstName: "Alex",
      lastName: "Sample",
      currentRun: {
        runId: 147,
        busNumber: "BUS 012",
        activeVehicle: "BUS 057",
        isSubstitute: true,
        windowStart: 525,
        windowEnd: 550,
      },
      todaysRuns: [
        { runId: 147, busNumber: "BUS 012", activeVehicle: "BUS 057", isSubstitute: true,
          windowStart: 525, windowEnd: 550, myStopAction: "Pickup", myStopTimeMinutes: 542 },
        { runId: 154, busNumber: "BUS 012", activeVehicle: "BUS 012", isSubstitute: false,
          windowStart: 705, windowEnd: 734, myStopAction: "Dropoff", myStopTimeMinutes: 734 },
      ],
      ...overrides,
    });

    beforeEach(() => {
      bridge.discoveredStudents.clear();
    });

    it("publishes all 6 discovery configs on first call", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());

      const topics = publishCalls.map((c) => c[0]);
      assert.ok(topics.includes("homeassistant/device_tracker/myride_student_1234567/config"));
      assert.ok(topics.includes("homeassistant/sensor/myride_student_1234567_speed/config"));
      assert.ok(topics.includes("homeassistant/sensor/myride_student_1234567_heading/config"));
      assert.ok(topics.includes("homeassistant/binary_sensor/myride_student_1234567_moving/config"));
      assert.ok(topics.includes("homeassistant/sensor/myride_student_1234567_bus/config"));
      assert.ok(topics.includes("homeassistant/binary_sensor/myride_student_1234567_substitute/config"));
    });

    it("device name is the student's display name", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());

      const trackerCall = publishCalls.find(
        (c) => c[0] === "homeassistant/device_tracker/myride_student_1234567/config"
      );
      const payload = JSON.parse(trackerCall[1]);
      assert.equal(payload.device.name, "Alex Sample");
      assert.equal(payload.source_type, "gps");
      assert.deepEqual(payload.device.identifiers, ["myride_student_1234567"]);
    });

    it("discovery configs are retained", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());

      const discoveryCalls = publishCalls.filter((c) => c[0].includes("/config"));
      assert.ok(discoveryCalls.length >= 2);
      for (const call of discoveryCalls) {
        assert.deepEqual(call[2], { retain: true });
      }
    });

    it("is idempotent — discovery only published once per student", () => {
      bridge.publishStudent(makeStudent());
      const afterFirst = publishCalls.filter((c) => c[0].includes("/config")).length;
      bridge.publishStudent(makeStudent());
      const afterSecond = publishCalls.filter((c) => c[0].includes("/config")).length;
      assert.equal(afterFirst, afterSecond);
    });

    it("publishes state with activeVehicle", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());

      const stateCall = publishCalls.find(
        (c) => c[0] === "myride/student/1234567/state"
      );
      assert.ok(stateCall);
      assert.equal(stateCall[1], "BUS 057");
    });

    it("publishes substitute=ON when isSubstitute=true", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());

      const subCall = publishCalls.find((c) => c[0] === "myride/student/1234567/substitute");
      assert.ok(subCall);
      assert.equal(subCall[1], "ON");
    });

    it("publishes substitute=OFF when isSubstitute=false", () => {
      publishCalls.length = 0;
      const student = makeStudent();
      student.currentRun = { ...student.currentRun, activeVehicle: "BUS 012", isSubstitute: false };
      bridge.publishStudent(student);

      const subCall = publishCalls.find((c) => c[0] === "myride/student/1234567/substitute");
      assert.ok(subCall);
      assert.equal(subCall[1], "OFF");
    });

    it("attributes include regular_bus, active_bus, is_substitute, student_name", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());

      const attrCall = publishCalls.find((c) => c[0] === "myride/student/1234567/attributes");
      assert.ok(attrCall);
      const attrs = JSON.parse(attrCall[1]);
      assert.equal(attrs.regular_bus, "BUS 012");
      assert.equal(attrs.active_bus, "BUS 057");
      assert.equal(attrs.is_substitute, true);
      assert.equal(attrs.student_name, "Alex Sample");
    });

    it("attributes include todays_runs array", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());

      const attrCall = publishCalls.find((c) => c[0] === "myride/student/1234567/attributes");
      const attrs = JSON.parse(attrCall[1]);
      assert.equal(Array.isArray(attrs.todays_runs), true);
      assert.equal(attrs.todays_runs.length, 2);
    });

    it("todays_runs carries each run's window and own-stop time", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());

      const attrCall = publishCalls.find((c) => c[0] === "myride/student/1234567/attributes");
      const [am, pm] = JSON.parse(attrCall[1]).todays_runs;
      assert.deepEqual(
        { current: am.current, window_start: am.window_start, window_end: am.window_end,
          my_stop_action: am.my_stop_action, my_stop_time: am.my_stop_time },
        { current: true, window_start: "08:45", window_end: "09:10", my_stop_action: "Pickup", my_stop_time: "09:02" }
      );
      assert.deepEqual(
        { current: pm.current, window_start: pm.window_start, window_end: pm.window_end,
          my_stop_action: pm.my_stop_action, my_stop_time: pm.my_stop_time },
        { current: false, window_start: "11:45", window_end: "12:14", my_stop_action: "Dropoff", my_stop_time: "12:14" }
      );
    });

    it("skips when uniqueId is missing", () => {
      publishCalls.length = 0;
      bridge.publishStudent({ uniqueId: null, currentRun: {} });
      assert.equal(publishCalls.length, 0);
    });

    it("clears only the retained feed when starting on a no-run day", () => {
      publishCalls.length = 0;
      bridge.publishStudent({ uniqueId: "123", currentRun: null });
      assert.deepEqual(publishCalls, [["myride/student/123/feed_live", "OFF", { retain: true }]]);
    });

    it("substitute discovery uses device_class: problem", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());

      const subConfig = publishCalls.find(
        (c) => c[0] === "homeassistant/binary_sensor/myride_student_1234567_substitute/config"
      );
      const payload = JSON.parse(subConfig[1]);
      assert.equal(payload.device_class, "problem");
    });
  });

  describe("publishStudentLocation()", () => {
    const makeStudent = () => ({
      uniqueId: "1234567",
      firstName: "Alex",
      lastName: "Sample",
      currentRun: {
        runId: 147,
        busNumber: "BUS 012",
        activeVehicle: "BUS 057",
        isSubstitute: true,
      },
      todaysRuns: [],
    });
    const makeLocation = (overrides = {}) => ({
      assetUniqueId: "BUS 057",
      latitude: 40.689,
      longitude: -74.044,
      heading: 138,
      speed: 26,
      logTime: "2026-03-18T18:37:41Z",
      ...overrides,
    });

    beforeEach(() => {
      bridge.discoveredStudents.clear();
    });

    it("skips when the student has not been discovered yet", () => {
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(), makeLocation());
      assert.equal(publishCalls.length, 0);
    });

    it("skips when uniqueId is missing", () => {
      bridge.publishStudent(makeStudent()); // discover
      publishCalls.length = 0;
      bridge.publishStudentLocation({ uniqueId: null }, makeLocation());
      assert.equal(publishCalls.length, 0);
    });

    it("publishes gps_state, gps_attributes, speed, heading, moving", () => {
      bridge.publishStudent(makeStudent());
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(), makeLocation());

      const topics = publishCalls.map((c) => c[0]);
      assert.ok(topics.includes("myride/student/1234567/gps_state"));
      assert.ok(topics.includes("myride/student/1234567/gps_attributes"));
      assert.ok(topics.includes("myride/student/1234567/speed"));
      assert.ok(topics.includes("myride/student/1234567/heading"));
      assert.ok(topics.includes("myride/student/1234567/moving"));
    });

    it("gps_state is the reset payload for HA zone detection", () => {
      bridge.publishStudent(makeStudent());
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(), makeLocation());

      const stateCall = publishCalls.find((c) => c[0] === "myride/student/1234567/gps_state");
      assert.equal(stateCall[1], "None");
    });

    it("gps_attributes include lat/lng and the active bus", () => {
      bridge.publishStudent(makeStudent());
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(), makeLocation());

      const attrCall = publishCalls.find((c) => c[0] === "myride/student/1234567/gps_attributes");
      const attrs = JSON.parse(attrCall[1]);
      assert.equal(attrs.latitude, 40.689);
      assert.equal(attrs.longitude, -74.044);
      assert.equal(attrs.gps_accuracy, 10);
      assert.equal(attrs.active_bus, "BUS 057");
      assert.equal(attrs.regular_bus, "BUS 012");
      assert.equal(attrs.is_substitute, true);
    });

    it("publishes speed as string and moving ON/OFF", () => {
      bridge.publishStudent(makeStudent());
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(), makeLocation({ speed: 0 }));

      const speedCall = publishCalls.find((c) => c[0] === "myride/student/1234567/speed");
      assert.equal(speedCall[1], "0");
      const movingCall = publishCalls.find((c) => c[0] === "myride/student/1234567/moving");
      assert.equal(movingCall[1], "OFF");
    });
  });

  describe("stop tracking (my_stop / distance / eta / approaching)", () => {
    const myStop = {
      stopId: 1638,
      name: "MAPLE ST @ 3RD AVE",
      address: "MAPLE ST TESTBORO, NY 10001",
      lat: 41.5,
      lng: -72.0,
      actionType: "Pickup",
      stopTime: "1900-01-01T09:01:52.277",
      stopTimeMinutes: 541,
      etaMinutes: 0,
    };
    const makeStudent = (stop = myStop) => ({
      uniqueId: "1234567",
      firstName: "Alex",
      lastName: "Sample",
      currentRun: {
        runId: 719,
        busNumber: "BUS 012",
        activeVehicle: "BUS 012",
        isSubstitute: false,
        myStop: stop,
        myStopSeq: 14,
        totalStops: 17,
        stopSchedule: [{ seq: 0, stopId: 3704, time: "08:49", done: true }],
        scheduledTime: "09:01",
        stopsAway: 3,
      },
      todaysRuns: [],
    });
    // Bus ~145m from the stop (well within the 500m default radius)
    const near = { assetUniqueId: "BUS 012", latitude: 41.5013, longitude: -72.0, heading: 200, speed: 20, logTime: "2026-09-10T13:01:00Z" };
    // Bus ~2.2km away
    const far = { ...near, latitude: 41.52, longitude: -72.0 };

    beforeEach(() => {
      bridge.discoveredStudents.clear();
    });

    it("publishes discovery for my_stop, distance, eta and approaching", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());
      const topics = publishCalls.map((c) => c[0]);
      assert.ok(topics.includes("homeassistant/sensor/myride_student_1234567_my_stop/config"));
      assert.ok(topics.includes("homeassistant/sensor/myride_student_1234567_distance_to_stop/config"));
      assert.ok(topics.includes("homeassistant/sensor/myride_student_1234567_eta/config"));
      assert.ok(topics.includes("homeassistant/binary_sensor/myride_student_1234567_approaching/config"));
    });

    it("my_stop state is the stop name; attributes carry schedule and position", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());
      const stateCall = publishCalls.find((c) => c[0] === "myride/student/1234567/my_stop");
      assert.equal(stateCall[1], "MAPLE ST @ 3RD AVE");
      const attrs = JSON.parse(
        publishCalls.find((c) => c[0] === "myride/student/1234567/my_stop_attributes")[1]
      );
      assert.equal(attrs.stop_id, 1638);
      assert.equal(attrs.action, "Pickup");
      assert.equal(attrs.stop_number, 15); // seq 14 → 1-based 15
      assert.equal(attrs.total_stops, 17);
      assert.equal(attrs.schedule.length, 1);
    });

    it("my_stop state is 'None' (HA unknown) when the run has no myStop", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent(null));
      const stateCall = publishCalls.find((c) => c[0] === "myride/student/1234567/my_stop");
      assert.equal(stateCall[1], "None");
    });

    it("publishes discovery for scheduled_time and stops_away", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());
      const topics = publishCalls.map((c) => c[0]);
      assert.ok(topics.includes("homeassistant/sensor/myride_student_1234567_scheduled_time/config"));
      assert.ok(topics.includes("homeassistant/sensor/myride_student_1234567_stops_away/config"));
    });

    it("evicts legacy retained per-fix values on first discovery (upgrade migration)", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());
      for (const t of ["distance_to_stop", "eta", "delay", "predicted_arrival", "stops_away"]) {
        const evict = publishCalls.find(
          (c) => c[0] === `myride/student/1234567/${t}` && c[1] === "" && c[2] && c[2].retain === true
        );
        assert.ok(evict, `expected a retained empty payload evicting stale ${t}`);
      }
    });

    it("evicts only once — not again on the next poll for the same student", () => {
      bridge.publishStudent(makeStudent()); // first sight → evict
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent()); // same student, no re-eviction
      const evictions = publishCalls.filter(
        (c) => c[0] === "myride/student/1234567/eta" && c[1] === "" && c[2] && c[2].retain === true
      );
      assert.equal(evictions.length, 0);
    });

    it("publishes scheduled_time (HH:MM) from the current run", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());
      assert.equal(
        publishCalls.find((c) => c[0] === "myride/student/1234567/scheduled_time")[1],
        "09:01"
      );
    });

    it("does not compute stops_away from the poll (route-derived per fix; poll only clears/evicts it)", () => {
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent());
      // The poll may clear stops_away to "None" (via _clearStopProgress) or evict a
      // stale retained value with "" — but must never publish a computed count.
      const stateCalls = publishCalls.filter((c) => c[0] === "myride/student/1234567/stops_away");
      for (const call of stateCalls) {
        assert.ok(
          call[1] === "None" || call[1] === "",
          `poll must only clear/evict stops_away, not compute it (got "${call[1]}")`
        );
      }
    });

    it("scheduled_time is 'None' when the run has no myStop", () => {
      publishCalls.length = 0;
      const s = makeStudent(null);
      s.currentRun.scheduledTime = null;
      bridge.publishStudent(s);
      assert.equal(
        publishCalls.find((c) => c[0] === "myride/student/1234567/scheduled_time")[1],
        "None"
      );
    });

    it("turns approaching ON and publishes distance/eta when the bus is near and moving", () => {
      bridge.publishStudent(makeStudent());
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(), near);

      const dist = Number(publishCalls.find((c) => c[0] === "myride/student/1234567/distance_to_stop")[1]);
      assert.ok(dist > 0 && dist < 500, `expected <500m, got ${dist}`);
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/approaching")[1], "ON");
      const eta = publishCalls.find((c) => c[0] === "myride/student/1234567/eta")[1];
      assert.ok(Number(eta) >= 0, `expected numeric eta, got ${eta}`);
    });

    it("turns approaching OFF when the bus is beyond the radius", () => {
      bridge.publishStudent(makeStudent());
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(), far);
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/approaching")[1], "OFF");
    });

    it("sets eta to None when stopped, but still publishes distance", () => {
      bridge.publishStudent(makeStudent());
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(), { ...near, speed: 0 });
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/eta")[1], "None");
      assert.ok(publishCalls.find((c) => c[0] === "myride/student/1234567/distance_to_stop"));
    });

    it("publishes None distance/eta and OFF approaching when the stop has no coordinates", () => {
      const noCoords = { ...myStop, lat: null, lng: null };
      bridge.publishStudent(makeStudent(noCoords));
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(noCoords), near);
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/distance_to_stop")[1], "None");
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/eta")[1], "None");
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/approaching")[1], "OFF");
    });

    it("honors a custom approachRadiusMeters", () => {
      const tight = new MqttBridge({ broker: "mqtt://localhost", port: 1883, approachRadiusMeters: 50 });
      tight.publishStudent(makeStudent());
      publishCalls.length = 0;
      tight.publishStudentLocation(makeStudent(), near); // ~145m away, radius 50
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/approaching")[1], "OFF");
    });

    it("falls back to the 500m default for a NaN/≤0 approachRadiusMeters", () => {
      for (const bad of [NaN, 0, -100, undefined]) {
        const b = new MqttBridge({ broker: "mqtt://localhost", port: 1883, approachRadiusMeters: bad });
        assert.equal(b.approachRadiusMeters, 500, `bad value ${bad} should fall back to 500`);
      }
    });

    it("clears stale distance/eta/approaching when the student's stop changes", () => {
      // First run: stop is nearby and moving → approaching ON, distance set.
      bridge.publishStudent(makeStudent());
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(), near);
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/approaching")[1], "ON");

      // Poll switches to a different stop (e.g. AM→PM) with no location yet.
      publishCalls.length = 0;
      const otherStop = { ...myStop, stopId: 9999, name: "OTHER STOP", lat: 40.0, lng: -75.0 };
      bridge.publishStudent(makeStudent(otherStop));

      // Progress topics must be blanked (None → unknown), not left showing the previous stop.
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/distance_to_stop")[1], "None");
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/eta")[1], "None");
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/approaching")[1], "OFF");
    });

    it("does not re-clear progress when the stop is unchanged between polls", () => {
      bridge.publishStudent(makeStudent());
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent()); // same stop id
      assert.equal(publishCalls.filter((c) => c[0] === "myride/student/1234567/approaching").length, 0);
      assert.equal(publishCalls.filter((c) => c[0] === "myride/student/1234567/distance_to_stop").length, 0);
    });

    it("clears progress when the stop becomes unavailable", () => {
      bridge.publishStudent(makeStudent());
      bridge.publishStudentLocation(makeStudent(), near);
      publishCalls.length = 0;
      bridge.publishStudent(makeStudent(null)); // no myStop
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/distance_to_stop")[1], "None");
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/approaching")[1], "OFF");
    });

    it("clears progress at the AM→PM transition even though the stop id is unchanged", () => {
      // AM run: same home stop id, nearby & moving → approaching ON.
      bridge.publishStudent(makeStudent());
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(), near);
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/approaching")[1], "ON");

      // PM run: same stopId (1638) but different runId + active vehicle.
      const pm = makeStudent();
      pm.currentRun = { ...pm.currentRun, runId: 794, activeVehicle: "BUS 057" };
      publishCalls.length = 0;
      bridge.publishStudent(pm);
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/distance_to_stop")[1], "None");
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/approaching")[1], "OFF");
    });

    it("clears progress and marks the stop unknown when there is no current run", () => {
      bridge.publishStudent(makeStudent());
      bridge.publishStudentLocation(makeStudent(), near); // approaching ON, retained
      publishCalls.length = 0;
      bridge.publishStudent({ uniqueId: "1234567", currentRun: null }); // no-school day
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/my_stop")[1], "None");
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/distance_to_stop")[1], "None");
      assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/approaching")[1], "OFF");
    });
  });

  describe("route-aware distance & ETA", () => {
    // Route runs due north along -72.0; legs are 1000 m each (hand-set cumulative,
    // independent of the haversine leg lengths so the assertions are exact). The
    // stop pin sits at the last vertex → cumulativeAtStopMeters = 3000. All fabricated.
    const routePolyline = [
      [41.50, -72.0],
      [41.51, -72.0],
      [41.52, -72.0],
      [41.53, -72.0],
    ];
    const cumulativeMeters = [0, 1000, 2000, 3000];
    const routeStop = {
      stopId: 1638,
      name: "MAPLE ST @ 3RD AVE",
      lat: 41.53,
      lng: -72.0,
      actionType: "Pickup",
      stopTime: "1900-01-01T09:01:00",
      stopTimeMinutes: 541,
      routePolyline,
      cumulativeMeters,
      cumulativeAtStopMeters: 3000,
      // Scheduled time at each vertex's cumulative position (minutes-since-midnight):
      // 08:50, 08:54, 08:58, 09:01. The last matches stopTimeMinutes (541).
      scheduleCheckpoints: [
        { cum: 0, sched: 530, seq: 0 },
        { cum: 1000, sched: 534, seq: 1 },
        { cum: 2000, sched: 538, seq: 2 },
        { cum: 3000, sched: 541, seq: 3 },
      ],
      // Stops before my stop (at cum 3000): the ones at cum 0, 1000, 2000.
      upstreamStopCums: [0, 1000, 2000],
      // Run identity (normalizeStudent stamps this alongside the geometry). The served
      // latch keys on runContext.runId + stopId + service date.
      runContext: { runId: 719, busNumber: "BUS 012", totalStops: 3 },
    };
    const plainStop = {
      stopId: 1638, name: "MAPLE ST @ 3RD AVE", lat: 41.53, lng: -72.0,
      actionType: "Pickup", stopTime: "1900-01-01T09:01:00", stopTimeMinutes: 541,
    };
    const makeStudent = (stop) => ({
      uniqueId: "1234567",
      firstName: "Alex",
      lastName: "Sample",
      currentRun: {
        runId: 719, busNumber: "BUS 012", activeVehicle: "BUS 012",
        isSubstitute: false, myStop: stop, myStopSeq: 2, totalStops: 3,
        stopSchedule: [],
      },
      todaysRuns: [],
    });
    const at = (lat, lng, overrides = {}) => ({
      assetUniqueId: "BUS 012", latitude: lat, longitude: lng,
      heading: 0, speed: 20, logTime: "2026-09-11T13:01:00Z", ...overrides,
    });

    beforeEach(() => {
      bridge.discoveredStudents.clear();
    });

    describe("_routeDistanceMeters()", () => {
      // Source timestamps (ms). Normal cadence is ~30 s between frames; at
      // ROUTE_MAX_PLAUSIBLE_MPS (30) that permits ~150 + 30×30 = 1050 m of forward
      // progress — enough for one 1000 m vertex step but not a 3000 m jump.
      const t0 = 1_000_000;
      const t = (sec) => t0 + sec * 1000;

      it("returns cumulativeAtStop − cumulativeAtBus for a mid-route bus", () => {
        // Bus on vertex idx1 (cum 1000) → remaining 3000 − 1000 = 2000.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -72.0, t0), 2000);
      });

      it("clamps remaining at 0 when the bus is at/after the stop vertex", () => {
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.53, -72.0, t0), 0);
      });

      it("returns null when route geometry is missing", () => {
        assert.equal(bridge._routeDistanceMeters("s1", plainStop, 41.51, -72.0, t0), null);
      });

      it("returns null when the bus is off-route (snap beyond threshold)", () => {
        // ~0.02° longitude east (~1.6 km) — well past the 150 m snap cutoff.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t0), null);
      });

      it("persists no state while off-route before any baseline is acquired", () => {
        // A run that starts off-route (never snapped on) must not accumulate hold
        // state — otherwise every fix would re-log failure #1 forever. Repeated
        // off-route fixes return null and leave the guard map empty until a real
        // on-route fix establishes the baseline.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t0), null);
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(30)), null);
        assert.equal(bridge.lastRouteCumByStudent.has("s1"), false);
        // Once on-route, a fix is accepted and becomes the baseline.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -72.0, t(60)), 2000);
        assert.equal(bridge.lastRouteCumByStudent.has("s1"), true);
      });

      it("holds the baseline on a backward jump, then re-acquires", () => {
        // Accept a forward reading at vertex idx2 (cum 2000).
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.52, -72.0, t0), 1000);
        // A jump back to idx0 (cum 0) is > 50 m backward → rejected, but within the
        // hold budget it returns the held distance from the baseline (cum 2000 → 1000),
        // not null and not the bad snap's value.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.50, -72.0, t(30)), 1000);
        // Baseline preserved: a plausible forward reading (~30 s later) is accepted.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.53, -72.0, t(60)), 0);
      });

      it("holds the baseline on an implausible forward jump, then re-acquires", () => {
        // Accept an early reading at vertex idx0 (cum 0).
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.50, -72.0, t0), 3000);
        // +3000 m over ~30 s (≈100 m/s) is implausible → rejected as a wrong-pass
        // snap, but held at the baseline distance (cum 0 → 3000) within budget.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.53, -72.0, t(30)), 3000);
        // Baseline preserved: a plausible +1000 m step (~30 s) is accepted.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -72.0, t(60)), 2000);
      });

      it("tracks the guard per student id", () => {
        bridge._routeDistanceMeters("a", routeStop, 41.52, -72.0, t0); // a → 2000
        // Student b has no baseline, so an early-route reading is accepted.
        assert.equal(bridge._routeDistanceMeters("b", routeStop, 41.50, -72.0, t0), 3000);
      });

      it("holds a recurring wrong-pass snap within budget, then reseeds once route mode is off", () => {
        // Baseline at the route start (cum 0).
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.50, -72.0, t0), 3000);
        // A far-ahead snap (cum 3000) recurs at normal cadence. Each frame's elapsed
        // is only ~30 s, so it stays rejected — for the first ROUTE_MAX_HELD_FIXES (3)
        // rejections the baseline distance is held (3000)...
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.53, -72.0, t(30)), 3000);
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.53, -72.0, t(60)), 3000);
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.53, -72.0, t(90)), 3000);
        // ...then the hold budget is exhausted and it returns null (route mode off).
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.53, -72.0, t(120)), null);
        // A wrong-pass streak that outlived the hold budget means the *baseline* is the
        // suspect (every fix is on the route yet inconsistent with it), so the next fix
        // re-acquires fresh instead of being compared against it (2026-09-23: one bad
        // acquisition otherwise rejects every correct fix until the bus catches up).
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.53, -72.0, t(150)), 0);
        assert.equal(bridge.lastRouteCumByStudent.get("s1").wrongPassStreak, 0);
      });

      it("does not reseed on an off-route streak (the baseline is kept for re-acquisition)", () => {
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -72.0, t0), 2000);
        for (const sec of [30, 60, 90, 120, 150]) {
          bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(sec));
        }
        assert.equal(bridge.lastRouteCumByStudent.get("s1").cum, 1000);
        assert.equal(bridge.lastRouteCumByStudent.get("s1").wrongPassStreak, 0);
      });

      it("does not hold across a feed gap: an old baseline is not re-published", () => {
        // 2026-09-23: no fixes 09:07→09:22; the first fixes after the gap snapped
        // off-route and — being only failure #1/#2 by count — re-published the
        // pre-gap position as current. The hold is also bounded by age.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -72.0, t0), 2000);
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(15 * 60)), null);
        assert.equal(bridge.routeModeActiveByStudent.get("s1"), false);
        // Baseline kept (off-route preserves the accept clock), so the bus rejoining
        // the route further along is re-acquired on the huge elapsed allowance.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.53, -72.0, t(15 * 60 + 15)), 0);
      });

      it("still holds a short off-route burst at normal cadence (age bound not reached)", () => {
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -72.0, t0), 2000);
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(40)), 2000);
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(80)), 2000);
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(120)), 2000);
        // 4th failure: the count bound ends the hold.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(160)), null);
      });

      it("ends the hold on age even while within the count budget", () => {
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -72.0, t0), 2000);
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(60)), 2000); // #1, 60 s
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(121)), null); // #2, 121 s
      });

      it("re-acquires after a multi-frame off-route stretch (accept clock preserved)", () => {
        // Accepted baseline at cum 1000.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -72.0, t0), 2000);
        // The bus drives across a connector gap the polyline doesn't cover: several
        // consecutive off-route frames at normal cadence. These hold, then exhaust
        // the budget — but they must NOT advance the accept clock, or the eventual
        // re-acquisition only gets one frame's forward allowance.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(15)), 2000); // held
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(30)), 2000); // held
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(45)), 2000); // held
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -71.98, t(60)), null);  // budget spent
        // Bus rejoins the route far ahead (cum 3000) 75 s after the last accepted
        // fix. Because off-route frames preserved the t0 accept clock, elapsed is 75 s
        // → allowance 150 + 75×30 = 2400 m ≥ the 2000 m advance → re-acquired. (If the
        // off-route holds had advanced the clock, elapsed would be 15 s → 600 m → the
        // fix would be wrongly rejected and route mode lost for the rest of the run.)
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.53, -72.0, t(75)), 0);
      });

      it("falls back to a small allowance when the source timestamp is unknown", () => {
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.50, -72.0), 3000);
        // No nowMs → elapsed treated as 0 → only the 150 m base is allowed, so a
        // +1000 m step is rejected — but held at the baseline distance (3000) within budget.
        assert.equal(bridge._routeDistanceMeters("s1", routeStop, 41.51, -72.0), 3000);
      });

      describe("self-overlapping route (pass disambiguation)", () => {
        // The route passes the "overlap" point twice: northbound at V1 (cum 1000),
        // then — after a loop east and back — westbound at V5 (cum 5000). V5 sits a
        // hair closer to the overlap fix than V1, so a global nearest-vertex snap
        // lands on the *second* pass (the 2026-09-23 wrong-pass acquisition).
        // Hand-set cumulative; stop at the last vertex (cum 7000). All fabricated.
        const loopPolyline = [
          [41.50, -72.0],      // V0  cum 0
          [41.51, -72.0],      // V1  cum 1000  ← pass 1 (northbound)
          [41.52, -72.0],      // V2  cum 2000
          [41.52, -71.99],     // V3  cum 3000
          [41.51, -71.99],     // V4  cum 4000
          [41.51, -72.00001],  // V5  cum 5000  ← pass 2 (westbound)
          [41.51, -72.01],     // V6  cum 6000
          [41.50, -72.01],     // V7  cum 7000  (stop)
        ];
        const loopStop = {
          ...routeStop,
          lat: 41.50, lng: -72.01,
          routePolyline: loopPolyline,
          cumulativeMeters: [0, 1000, 2000, 3000, 4000, 5000, 6000, 7000],
          cumulativeAtStopMeters: 7000,
        };
        const OVERLAP = [41.51, -72.00001];

        it("acquires the pass matching the bus heading (northbound → first pass)", () => {
          assert.equal(
            bridge._routeDistanceMeters("s1", loopStop, ...OVERLAP, t0, 355, 20), 6000
          );
        });

        it("acquires the pass matching the bus heading (westbound → second pass)", () => {
          assert.equal(
            bridge._routeDistanceMeters("s1", loopStop, ...OVERLAP, t0, 268, 20), 2000
          );
        });

        it("acquires the earliest pass when the heading is unusable (bus stopped)", () => {
          // Heading 268 would pick pass 2, but at 0 mph it is stale → ignored.
          assert.equal(
            bridge._routeDistanceMeters("s1", loopStop, ...OVERLAP, t0, 268, 0), 6000
          );
        });

        it("resolves the overlap against the baseline instead of rejecting it", () => {
          // Baseline at V0 (cum 0). At the overlap 30 s later with no heading, pass 1
          // (cum 1000) is inside the wrong-pass window and pass 2 (cum 5000) is not →
          // pass 1 is taken. The old global-nearest snap picked pass 2 and rejected it.
          assert.equal(bridge._routeDistanceMeters("s1", loopStop, 41.50, -72.0, t0), 7000);
          assert.equal(bridge._routeDistanceMeters("s1", loopStop, ...OVERLAP, t(30)), 6000);
          assert.equal(bridge.lastRouteCumByStudent.get("s1").failCount, 0);
        });

        it("recovers from a wrong-pass acquisition by reseeding", () => {
          // Wrongly acquired on pass 2 (cum 5000) — e.g. a heading that happened to
          // agree with it. The bus is really on pass 1, northbound: every correct fix
          // is behind the baseline → wrong-pass, held ×3, then route mode off...
          assert.equal(bridge._routeDistanceMeters("s1", loopStop, ...OVERLAP, t0, 268, 20), 2000);
          for (const sec of [30, 60, 90]) {
            assert.equal(bridge._routeDistanceMeters("s1", loopStop, ...OVERLAP, t(sec), 0, 20), 2000);
          }
          assert.equal(bridge._routeDistanceMeters("s1", loopStop, ...OVERLAP, t(120), 0, 20), null);
          // ...and the next fix reseeds onto the heading-consistent pass 1.
          assert.equal(bridge._routeDistanceMeters("s1", loopStop, ...OVERLAP, t(150), 0, 20), 6000);
        });

        it("uses the NewLocation heading/speed when publishing", () => {
          const s = makeStudent(loopStop);
          bridge.publishStudent(s);
          publishCalls.length = 0;
          bridge.publishStudentLocation(s, at(...OVERLAP, { heading: 268, speed: 20 }));
          const distTopic = `myride/student/${bridge._sanitizeId(s.uniqueId)}/distance_to_stop`;
          const dist = publishCalls.find((c) => c[0] === distTopic)[1];
          assert.equal(dist, "2000");
        });
      });
    });

    it("publishes route distance (not haversine) for distance_to_stop and eta", () => {
      bridge.publishStudent(makeStudent(routeStop));
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(routeStop), at(41.51, -72.0));

      // Route remaining is exactly 2000; crow-flies to the pin (0.02°) is ~2224 m.
      const dist = Number(publishCalls.find((c) => c[0] === "myride/student/1234567/distance_to_stop")[1]);
      assert.equal(dist, 2000);
      // ETA = 2000 m ÷ (20 mph × 26.8224) ≈ 3.7 → 4 min.
      const eta = Number(publishCalls.find((c) => c[0] === "myride/student/1234567/eta")[1]);
      assert.equal(eta, 4);
    });

    it("falls back to haversine distance when the stop has no route geometry", () => {
      bridge.publishStudent(makeStudent(plainStop));
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(plainStop), at(41.51, -72.0));

      const dist = Number(publishCalls.find((c) => c[0] === "myride/student/1234567/distance_to_stop")[1]);
      // Crow-flies over 0.02° latitude ≈ 2224 m — clearly not the 2000 m route value.
      assert.ok(dist > 2200 && dist < 2250, `expected ~2224m haversine, got ${dist}`);
    });

    it("falls back to haversine when the bus is off-route", () => {
      bridge.publishStudent(makeStudent(routeStop));
      publishCalls.length = 0;
      // Off-route east: route snap exceeds 150 m → haversine to the pin instead.
      bridge.publishStudentLocation(makeStudent(routeStop), at(41.51, -71.98));
      const dist = Number(publishCalls.find((c) => c[0] === "myride/student/1234567/distance_to_stop")[1]);
      assert.ok(dist > 2000, `expected haversine (>2000m), got ${dist}`);
    });

    it("rejects an implausible snap (route ≪ crow-flies) and falls back to haversine", () => {
      // Field failure signature: the snap would put the bus 400 m from the stop by
      // road (< the 500 m radius) while it is ~2224 m away crow-flies. A road path
      // can't be shorter than a straight line, so this is a confidently-wrong snap
      // (classically a fix landing on the wrong part of the polyline). The route
      // reading is rejected: distance_to_stop falls back to haversine, the route-only
      // sensors blank, route_snap_ok is OFF, and approaching (always haversine) is OFF.
      const shortRouteStop = { ...routeStop, cumulativeAtStopMeters: 1400 };
      bridge.publishStudent(makeStudent(shortRouteStop));
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(shortRouteStop), at(41.51, -72.0));

      const last = (topic) => publishCalls.find((c) => c[0] === topic)[1];
      const dist = Number(last("myride/student/1234567/distance_to_stop"));
      assert.ok(dist > 2000, `expected haversine fallback (~2224 m), got ${dist}`);
      assert.equal(last("myride/student/1234567/approaching"), "OFF");
      assert.equal(last("myride/student/1234567/route_snap_ok"), "OFF");
      assert.equal(last("myride/student/1234567/stops_away"), "None");
    });

    it("accepts a post-stop fix once progression is established, then blanks it as served", () => {
      // Stop pin sits mid-route at the cum-2000 vertex; the route continues to the
      // cum-3000 vertex. With a baseline established (a fix AT the stop), the next fix
      // one vertex past it is ~1112 m from the pin crow-flies (well past the 500 m
      // approach radius) with a route distance clamped to 0 — the valid "passed" state,
      // reached by continuous progression. The route snap must NOT be rejected:
      // route_snap_ok stays ON (on-route tracking is healthy). But because the bus has
      // left the radius the stop is *served*, so distance_to_stop / stops_away blank to
      // "None" rather than freeze at 0 for the rest of the run (the frozen-ribbon bug).
      const midRouteStop = { ...routeStop, lat: 41.52, lng: -72.0, cumulativeAtStopMeters: 2000 };
      bridge.publishStudent(makeStudent(midRouteStop));
      // Fix 1 — at the stop (cum 2000): establishes the baseline (accepted via proximity).
      bridge.publishStudentLocation(
        makeStudent(midRouteStop),
        at(41.52, -72.0, { logTime: "2026-09-11T13:01:00Z" })
      );
      publishCalls.length = 0;
      // Fix 2 — one vertex past (cum 3000), 30 s later (a plausible 1000 m step).
      bridge.publishStudentLocation(
        makeStudent(midRouteStop),
        at(41.53, -72.0, { logTime: "2026-09-11T13:01:30Z" })
      );

      const last = (topic) => publishCalls.find((c) => c[0] === topic)[1];
      assert.equal(last("myride/student/1234567/route_snap_ok"), "ON");
      assert.equal(last("myride/student/1234567/distance_to_stop"), "None");
      assert.equal(last("myride/student/1234567/eta"), "None");
      assert.equal(last("myride/student/1234567/stops_away"), "None");
    });

    it("keeps the arrived 0/0 values while the bus is still at the stop (within radius)", () => {
      // routeStop's pin is at the cum-3000 vertex (41.53,-72.0). A fix right on the pin
      // clamps route distance to 0 AND is inside the 500 m radius → the genuine
      // "At your stop" moment, distinct from "served and drove away": the arrived
      // values are kept (distance 0, stops_away 0) rather than blanked.
      bridge.publishStudent(makeStudent(routeStop));
      // Baseline just before the stop so the post-stop fix is accepted by progression.
      bridge.publishStudentLocation(makeStudent(routeStop), at(41.52, -72.0, { logTime: "2026-09-11T13:01:00Z" }));
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(routeStop), at(41.53, -72.0, { logTime: "2026-09-11T13:01:30Z", speed: 0 }));

      const last = (topic) => publishCalls.find((c) => c[0] === topic)[1];
      assert.equal(last("myride/student/1234567/route_snap_ok"), "ON");
      assert.equal(last("myride/student/1234567/approaching"), "ON");
      assert.equal(Number(last("myride/student/1234567/distance_to_stop")), 0);
      assert.equal(last("myride/student/1234567/stops_away"), "0");
    });

    it("does not freeze distance/stops_away at 0 as the bus drives away after serving the stop", () => {
      // Regression for the 2026-09-18 frozen-ribbon incident: after serving the stop the
      // bridge kept republishing distance_to_stop=0 / stops_away=0 on every fix for the
      // rest of the run (each republish also resetting expire_after), so the card read a
      // fresh "At your stop" 11 min after the bus had gone. Now that the bus has left the
      // approach radius those topics must publish "None" on EVERY departing fix.
      const midRouteStop = { ...routeStop, lat: 41.52, lng: -72.0, cumulativeAtStopMeters: 2000 };
      const student = makeStudent(midRouteStop);
      bridge.publishStudent(student);
      // Baseline at the stop, then a run of fixes marching down-route away from it.
      bridge.publishStudentLocation(student, at(41.52, -72.0, { logTime: "2026-09-11T13:01:00Z" }));
      const last = (topic) => {
        const hit = [...publishCalls].reverse().find((c) => c[0] === topic);
        return hit ? hit[1] : undefined;
      };
      // Fixes at cum 3000 (past the pin, >1 km crow-flies) at 13:01:30, 13:02:00, 13:02:30.
      for (const ms of [30000, 60000, 90000]) {
        publishCalls.length = 0;
        bridge.publishStudentLocation(
          student,
          at(41.53, -72.0, { logTime: new Date(Date.parse("2026-09-11T13:01:00Z") + ms).toISOString() })
        );
        assert.equal(last("myride/student/1234567/distance_to_stop"), "None", `distance served @ +${ms}ms`);
        assert.equal(last("myride/student/1234567/eta"), "None", `eta served @ +${ms}ms`);
        assert.equal(last("myride/student/1234567/stops_away"), "None", `stops_away served @ +${ms}ms`);
        assert.equal(last("myride/student/1234567/approaching"), "OFF", `approaching served @ +${ms}ms`);
      }
    });

    it("stays served when the bus drives off the route endpoint past the hold budget", () => {
      // The student's stop is at the route endpoint (routeStop pin = cum-3000 vertex).
      // After serving it the departing bus snaps off-polyline; _routeDistanceMeters
      // holds the zero for ROUTE_MAX_HELD_FIXES, then returns null. Without a latch the
      // served flag would flip back to false on that fix and distance_to_stop / eta
      // would reappear as a growing haversine value to the already-served stop. The
      // per-run served latch must keep them blank across the budget-exhaustion boundary.
      const last = (topic) => {
        const hit = [...publishCalls].reverse().find((c) => c[0] === topic);
        return hit ? hit[1] : undefined;
      };
      const student = makeStudent(routeStop);
      bridge.publishStudent(student);
      const t0 = Date.parse("2026-09-11T13:01:00Z");
      // Approach the endpoint, then arrive on the pin (within radius → not yet served).
      bridge.publishStudentLocation(student, at(41.52, -72.0, { logTime: new Date(t0).toISOString() }));
      bridge.publishStudentLocation(student, at(41.53, -72.0, { logTime: new Date(t0 + 30000).toISOString() }));
      // Now drive off-polyline east, well beyond the 500 m radius (~1662 m from the
      // pin): held ×3, then null on the 4th and 5th. Served must stay latched throughout.
      for (let i = 1; i <= 5; i++) {
        publishCalls.length = 0;
        bridge.publishStudentLocation(
          student,
          at(41.53, -71.98, { logTime: new Date(t0 + 30000 + i * 30000).toISOString() })
        );
        assert.equal(last("myride/student/1234567/distance_to_stop"), "None", `distance off-route fix #${i}`);
        assert.equal(last("myride/student/1234567/eta"), "None", `eta off-route fix #${i}`);
        assert.equal(last("myride/student/1234567/stops_away"), "None", `stops_away off-route fix #${i}`);
      }
      assert.ok(bridge.stopServedByStudent.get("1234567"), "served latch set");

      // The AM→PM flip (same stopId, different runId) is a new occurrence: the latch
      // does not carry over, so an approaching PM fix publishes a numeric distance again
      // rather than staying blank.
      const pmStop = { ...routeStop, runContext: { runId: 720, busNumber: "BUS 012", totalStops: 3 } };
      const pmRun = makeStudent(pmStop);
      pmRun.currentRun = { ...pmRun.currentRun, runId: 720 };
      bridge.publishStudent(pmRun);
      publishCalls.length = 0;
      bridge.publishStudentLocation(pmRun, at(41.51, -72.0, { logTime: new Date(t0 + 600000).toISOString() }));
      assert.notEqual(last("myride/student/1234567/distance_to_stop"), "None", "PM run is a fresh occurrence, not served");
    });

    it("does not carry the served latch into the next service day (stable run/stop)", () => {
      // Regression for the overnight-latch case: a student with a single stable daily
      // run reuses the same runId/stopId every day, so run/stop identity alone never
      // changes. The latch is scoped to the district-local service date, so a fix on the
      // next day is a new occurrence and the route sensors track fresh rather than
      // staying blank from yesterday's service.
      const last = (topic) => {
        const hit = [...publishCalls].reverse().find((c) => c[0] === topic);
        return hit ? hit[1] : undefined;
      };
      const student = makeStudent(routeStop);
      bridge.publishStudent(student);
      // Day 1: arrive at the endpoint stop, then depart beyond the radius → served.
      bridge.publishStudentLocation(student, at(41.52, -72.0, { logTime: "2026-09-11T13:01:00Z" }));
      bridge.publishStudentLocation(student, at(41.53, -72.0, { logTime: "2026-09-11T13:01:30Z" }));
      bridge.publishStudentLocation(student, at(41.53, -71.98, { logTime: "2026-09-11T13:02:00Z" }));
      assert.equal(last("myride/student/1234567/distance_to_stop"), "None", "served on day 1");

      // Day 2, same run/stop: a fix must NOT be treated as served — distance publishes
      // a value again (America/New_York: 2026-09-12 is a different service date).
      publishCalls.length = 0;
      bridge.publishStudentLocation(student, at(41.53, -71.98, { logTime: "2026-09-12T13:02:00Z" }));
      assert.notEqual(last("myride/student/1234567/distance_to_stop"), "None", "day 2 is a fresh occurrence");
    });

    it("keeps delay/predicted blank when a post-serve backward-jitter snap goes positive", () => {
      // Once served, ALL route-derived sensors must stay blank. The route guard tolerates
      // ROUTE_MONOTONIC_TOLERANCE_METERS (50 m) of backward jitter, so a post-serve fix
      // snapping to a vertex just before the stop is accepted with a small POSITIVE
      // routeMeters. delay/predicted_arrival must not reappear off the back of that (they
      // key on routeMeters > 0); they are forced null by the served latch alongside
      // distance/eta/stops_away. Needs a vertex within 50 m of the stop — the coarse 1 km
      // fixture can't express that, so use a fine one whose 4th vertex is ~30 m short.
      const finePolyline = [
        [41.50, -72.0], [41.51, -72.0], [41.52, -72.0], [41.5297, -72.0], [41.53, -72.0],
      ];
      const fineStop = {
        ...routeStop,
        routePolyline: finePolyline,
        cumulativeMeters: [0, 1000, 2000, 2970, 3000], // vertex idx3 is 30 m before the stop
        cumulativeAtStopMeters: 3000,
      };
      const last = (topic) => {
        const hit = [...publishCalls].reverse().find((c) => c[0] === topic);
        return hit ? hit[1] : undefined;
      };
      const student = makeStudent(fineStop);
      bridge.publishStudent(student);
      const t0 = Date.parse("2026-09-11T13:01:00Z");
      // Approach → arrive on the endpoint pin → depart off-route beyond the radius (served).
      bridge.publishStudentLocation(student, at(41.52, -72.0, { logTime: new Date(t0).toISOString() }));
      bridge.publishStudentLocation(student, at(41.53, -72.0, { logTime: new Date(t0 + 30000).toISOString() }));
      bridge.publishStudentLocation(student, at(41.53, -71.98, { logTime: new Date(t0 + 60000).toISOString() }));
      assert.equal(bridge.stopServedByStudent.get("1234567"), true, "served latched");

      // Backward-jitter fix: snaps to the cum-2970 vertex (30 m back, within the 50 m
      // tolerance) → accepted with routeMeters ≈ 30 (> 0) and back inside the radius.
      publishCalls.length = 0;
      bridge.publishStudentLocation(student, at(41.5297, -72.0, { logTime: new Date(t0 + 90000).toISOString() }));
      // All five route-derived sensors stay blank because the occurrence is still served.
      assert.equal(last("myride/student/1234567/delay"), "None", "delay stays blank when served");
      assert.equal(last("myride/student/1234567/predicted_arrival"), "None", "predicted stays blank when served");
      assert.equal(last("myride/student/1234567/distance_to_stop"), "None");
      assert.equal(last("myride/student/1234567/eta"), "None");
      assert.equal(last("myride/student/1234567/stops_away"), "None");
    });

    it("rejects a distant zero-distance snap when there is no baseline (wrong snap past the stop)", () => {
      // First fix against this geometry (no prior baseline — as after a run change
      // clears it) snaps to a vertex past the stop, so the route distance clamps to 0
      // while the bus is ~1112 m from the pin crow-flies. Without established
      // progression a zero candidate is indistinguishable from a wrong snap onto a
      // distant part of the route, so it is rejected: distance falls back to haversine,
      // stops_away blanks, and route_snap_ok is OFF (rather than a confident "arrived").
      const midRouteStop = { ...routeStop, lat: 41.52, lng: -72.0, cumulativeAtStopMeters: 2000 };
      bridge.publishStudent(makeStudent(midRouteStop));
      publishCalls.length = 0;
      bridge.publishStudentLocation(makeStudent(midRouteStop), at(41.53, -72.0)); // past the stop, no baseline

      const last = (topic) => publishCalls.find((c) => c[0] === topic)[1];
      assert.equal(last("myride/student/1234567/route_snap_ok"), "OFF");
      assert.ok(Number(last("myride/student/1234567/distance_to_stop")) > 1000);
      assert.equal(last("myride/student/1234567/stops_away"), "None");
    });

    it("does not reuse a stale baseline for the post-stop exemption after route mode is lost", () => {
      // Establish route mode, then blow the hold budget so route mode goes inactive
      // but the baseline is deliberately kept (for re-acquisition math). A later fix
      // that snaps past the stop clears the time-based wrong-pass allowance thanks to a
      // long gap — but because no fix has been ACCEPTED since the outage, its zero
      // candidate must NOT be waved through as "passed": it is rejected (haversine
      // fallback, route_snap_ok OFF), not republished as a confident arrival.
      const midRouteStop = { ...routeStop, lat: 41.52, lng: -72.0, cumulativeAtStopMeters: 2000 };
      const s = makeStudent(midRouteStop);
      bridge.publishStudent(s);
      // Baseline at cum 1000 (approaching).
      bridge.publishStudentLocation(s, at(41.51, -72.0, { logTime: "2026-09-11T13:01:00Z" }));
      // Four off-route fixes: held ×3, then give up on the 4th → route mode inactive,
      // baseline preserved (off-route holds keep the accepted clock at 13:01:00).
      for (const sec of [15, 30, 45, 60]) {
        const ss = String(sec).padStart(2, "0");
        bridge.publishStudentLocation(s, at(41.51, -71.98, { logTime: `2026-09-11T13:01:${ss}Z` }));
      }
      publishCalls.length = 0;
      // Long gap (5 min) → the wrong-pass forward allowance is huge, so a jump to the
      // past-stop vertex (cum 3000) passes it. The exemption must still not apply.
      bridge.publishStudentLocation(s, at(41.53, -72.0, { logTime: "2026-09-11T13:06:00Z" }));

      const last = (topic) => publishCalls.find((c) => c[0] === topic)[1];
      assert.equal(last("myride/student/1234567/route_snap_ok"), "OFF");
      assert.ok(Number(last("myride/student/1234567/distance_to_stop")) > 1000);
      assert.equal(last("myride/student/1234567/stops_away"), "None");
    });

    it("resets the wrong-pass guard when stop progress is cleared", () => {
      bridge.publishStudent(makeStudent(routeStop));
      bridge.publishStudentLocation(makeStudent(routeStop), at(41.52, -72.0)); // baseline 2000
      // A stop-identity change clears progress (and the route baseline).
      const moved = makeStudent(routeStop);
      moved.currentRun = { ...moved.currentRun, runId: 800, activeVehicle: "BUS 057" };
      bridge.publishStudent(moved);
      assert.equal(bridge.lastRouteCumByStudent.has("1234567"), false);
    });

    it("holds route-derived sensors through a transient off-route gap, then blanks", () => {
      const last = (topic) => {
        const hit = [...publishCalls].reverse().find((c) => c[0] === topic);
        return hit ? hit[1] : undefined;
      };
      const distTopic = "myride/student/1234567/distance_to_stop";
      const stopsTopic = "myride/student/1234567/stops_away";
      const student = makeStudent(routeStop);
      bridge.publishStudent(student);

      // Accept a mid-route fix at cum 1000: route distance 2000, one upstream stop
      // (cum 2000) still ahead → stops_away 1.
      bridge.publishStudentLocation(student, at(41.51, -72.0, { logTime: "2026-09-11T13:01:00Z" }));
      assert.equal(Number(last(distTopic)), 2000);
      assert.equal(last(stopsTopic), "1");

      // Now the bus snaps off-route (a thin connector stretch). Within the hold
      // budget the route-derived values are held — distance stays the route 2000
      // (NOT the ~2224 m haversine) and stops_away stays 1 (NOT "None").
      for (let i = 1; i <= 3; i++) {
        publishCalls.length = 0;
        bridge.publishStudentLocation(
          student,
          at(41.51, -71.98, { logTime: new Date(Date.parse("2026-09-11T13:01:00Z") + i * 30000).toISOString() })
        );
        assert.equal(Number(last(distTopic)), 2000, `held distance on failure #${i}`);
        assert.equal(last(stopsTopic), "1", `held stops_away on failure #${i}`);
      }

      // A 4th consecutive failure exhausts the budget: distance falls back to
      // haversine (>2200 m) and stops_away blanks to None (route mode off).
      publishCalls.length = 0;
      bridge.publishStudentLocation(
        student,
        at(41.51, -71.98, { logTime: new Date(Date.parse("2026-09-11T13:01:00Z") + 4 * 30000).toISOString() })
      );
      assert.ok(Number(last(distTopic)) > 2200, `expected haversine fallback, got ${last(distTopic)}`);
      assert.equal(last(stopsTopic), "None");
    });

    // Schedule-anchored delay + predicted arrival. The default bridge timezone is
    // America/New_York; the `at()` logTime is 2026-09-11T13:01:00Z (EDT, UTC−4) →
    // 09:01 local = 541 min. A bus at vertex idx1 (cum 1000) is where the schedule
    // put it at 08:54 (534 min), so it is 541 − 534 = 7 min behind → predicted
    // arrival = scheduled 09:01 (541) + 7 = 09:08.
    describe("schedule-anchored delay & predicted arrival", () => {
      it("publishes discovery for delay and predicted_arrival", () => {
        publishCalls.length = 0;
        bridge.publishStudent(makeStudent(routeStop));
        const topics = publishCalls.map((c) => c[0]);
        assert.ok(topics.includes("homeassistant/sensor/myride_student_1234567_delay/config"));
        assert.ok(topics.includes("homeassistant/sensor/myride_student_1234567_predicted_arrival/config"));
      });

      it("publishes signed delay and an ISO predicted arrival for a mid-route bus", () => {
        bridge.publishStudent(makeStudent(routeStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(makeStudent(routeStop), at(41.51, -72.0)); // cum 1000
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/delay")[1], "7");
        // Predicted 09:08 on 2026-09-11 (EDT) as an offset-aware timestamp.
        assert.equal(
          publishCalls.find((c) => c[0] === "myride/student/1234567/predicted_arrival")[1],
          "2026-09-11T09:08:00-04:00"
        );
      });

      it("reports a negative delay when the bus is ahead of schedule", () => {
        // Bus at vertex idx1 (cum 1000, scheduled 08:54 = 534), but the fix time is
        // 2026-09-11T12:52:00Z → 08:52 local = 532. now − S(cumBus) = 532 − 534 = −2
        // (2 min early). Predicted = scheduled 09:01 (541) + (−2) = 539 = 08:59.
        bridge.publishStudent(makeStudent(routeStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(
          makeStudent(routeStop),
          at(41.51, -72.0, { logTime: "2026-09-11T12:52:00Z" })
        );
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/delay")[1], "-2");
        assert.equal(
          publishCalls.find((c) => c[0] === "myride/student/1234567/predicted_arrival")[1],
          "2026-09-11T08:59:00-04:00"
        );
      });

      it("still reports delay/predicted while the bus is stopped (unlike ETA)", () => {
        bridge.publishStudent(makeStudent(routeStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(makeStudent(routeStop), at(41.51, -72.0, { speed: 0 }));
        // ETA goes unknown when stopped, but the schedule-anchored delay is not.
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/eta")[1], "None");
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/delay")[1], "7");
        assert.equal(
          publishCalls.find((c) => c[0] === "myride/student/1234567/predicted_arrival")[1],
          "2026-09-11T09:08:00-04:00"
        );
      });

      it("blanks delay/predicted to None when the stop has no route geometry", () => {
        bridge.publishStudent(makeStudent(plainStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(makeStudent(plainStop), at(41.51, -72.0));
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/delay")[1], "None");
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/predicted_arrival")[1], "None");
      });

      it("blanks delay/predicted to None once the bus reaches the stop (route distance 0)", () => {
        bridge.publishStudent(makeStudent(routeStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(makeStudent(routeStop), at(41.53, -72.0)); // at stop vertex
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/delay")[1], "None");
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/predicted_arrival")[1], "None");
      });

      it("blanks delay/predicted to None when the bus is off-route (no trusted snap)", () => {
        bridge.publishStudent(makeStudent(routeStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(makeStudent(routeStop), at(41.51, -71.98)); // off-route
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/delay")[1], "None");
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/predicted_arrival")[1], "None");
      });

      it("blanks an implausibly large delay (wrong-run schedule signature)", () => {
        // A fix whose local time is hours past the AM schedule — as happens when the
        // bus is snapped against the wrong run's timetable — yields |delay| ≫ 120 min
        // (here 15:01 local − 08:54 scheduled ≈ 367 min). No school run is that late;
        // the value is blanked rather than published (the field bug's −395 min).
        bridge.publishStudent(makeStudent(routeStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(
          makeStudent(routeStop),
          at(41.51, -72.0, { logTime: "2026-09-11T19:01:00Z" })
        );
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/delay")[1], "None");
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/predicted_arrival")[1], "None");
        // The route snap itself is fine — only the schedule-derived delay is nonsense.
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/route_snap_ok")[1], "ON");
      });
    });

    describe("route_snap_ok diagnostic", () => {
      it("publishes discovery for route_snap_ok", () => {
        publishCalls.length = 0;
        bridge.publishStudent(makeStudent(routeStop));
        const topics = publishCalls.map((c) => c[0]);
        assert.ok(topics.includes("homeassistant/binary_sensor/myride_student_1234567_route_snap_ok/config"));
      });

      it("is ON for an on-route fix", () => {
        bridge.publishStudent(makeStudent(routeStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(makeStudent(routeStop), at(41.51, -72.0));
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/route_snap_ok")[1], "ON");
      });

      it("is OFF when the bus is off-route with no baseline to hold", () => {
        bridge.publishStudent(makeStudent(routeStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(makeStudent(routeStop), at(41.51, -71.98)); // off-route, first fix
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/route_snap_ok")[1], "OFF");
      });
    });

    // Route-derived "stops away": count of upstream stops still ahead of the bus.
    // routeStop.upstreamStopCums = [0, 1000, 2000]; the stop is at cum 3000.
    describe("route-derived stops away", () => {
      it("counts upstream stops still ahead of a mid-route bus", () => {
        bridge.publishStudent(makeStudent(routeStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(makeStudent(routeStop), at(41.51, -72.0)); // cum 1000
        // Stops at cum 2000 remain ahead; cum 0 and 1000 are passed → 1 stop away.
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/stops_away")[1], "1");
      });

      it("counts all upstream stops when the bus is at the route start", () => {
        bridge.publishStudent(makeStudent(routeStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(makeStudent(routeStop), at(41.50, -72.0)); // cum 0
        // Stops at cum 1000 and 2000 are ahead (cum 0 is the bus's own position) → 2.
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/stops_away")[1], "2");
      });

      it("reports 0 once the bus passes the last upstream stop", () => {
        bridge.publishStudent(makeStudent(routeStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(makeStudent(routeStop), at(41.53, -72.0)); // cum 3000 (at stop)
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/stops_away")[1], "0");
      });

      it("publishes None when route mode is unavailable (no geometry)", () => {
        bridge.publishStudent(makeStudent(plainStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(makeStudent(plainStop), at(41.51, -72.0));
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/stops_away")[1], "None");
      });

      it("publishes None when the bus is off-route", () => {
        bridge.publishStudent(makeStudent(routeStop));
        publishCalls.length = 0;
        bridge.publishStudentLocation(makeStudent(routeStop), at(41.51, -71.98)); // off-route
        assert.equal(publishCalls.find((c) => c[0] === "myride/student/1234567/stops_away")[1], "None");
      });
    });
  });

  describe("disconnect()", () => {
    it("publishes offline status and ends client", async () => {
      publishCalls.length = 0;
      await bridge.disconnect();

      const offlineCall = publishCalls.find(
        (c) => c[0] === "myride/bridge/status" && c[1] === "offline"
      );
      assert.ok(offlineCall, "should publish offline status");
    });
  });

  describe("feed health (last_fix / feed_live)", () => {
    // Fabricated student and bus.
    const student = {
      uniqueId: "900001",
      firstName: "Test",
      lastName: "Student",
      currentRun: { runId: 1, busNumber: "BUS 900", activeVehicle: "BUS 900", isSubstitute: false },
      todaysRuns: [],
    };
    const fix = (overrides = {}) => ({
      assetUniqueId: "BUS 900", latitude: 41.5, longitude: -72.0,
      heading: 90, speed: 20, logTime: "2026-01-05T13:00:00Z", ...overrides,
    });
    const topicCalls = (topic) => publishCalls.filter((c) => c[0] === topic);

    it("publishes diagnostic discovery for last_fix (timestamp) and feed_live (connectivity)", () => {
      bridge.publishStudent(student);
      const lastFix = JSON.parse(topicCalls("homeassistant/sensor/myride_student_900001_last_fix/config")[0][1]);
      assert.equal(lastFix.device_class, "timestamp");
      assert.equal(lastFix.entity_category, "diagnostic");
      assert.equal(lastFix.state_topic, "myride/student/900001/last_fix");
      const live = JSON.parse(topicCalls("homeassistant/binary_sensor/myride_student_900001_feed_live/config")[0][1]);
      assert.equal(live.device_class, "connectivity");
      assert.equal(live.entity_category, "diagnostic");
      assert.equal(live.state_topic, "myride/student/900001/feed_live");
    });

    it("keeps data unavailable while idle and resets retained feed health before recovery", () => {
      const status = () => topicCalls("myride/bridge/status").at(-1)[1];
      const live = () => topicCalls("myride/student/900001/feed_live").at(-1)[1];
      onHandlers.connect();
      assert.equal(status(), "offline");
      bridge.publishStudent(student);
      assert.equal(live(), "OFF");
      for (const [topic, payload] of publishCalls) {
        if (!topic.endsWith("/config") || !payload) continue;
        const cfg = JSON.parse(payload);
        assert.equal(cfg.availability_mode, "all");
        assert.deepEqual(cfg.availability.map((a) => a.topic), [will.topic, "myride/bridge/status"]);
      }
      bridge.setTracking(true);
      bridge.publishStudentLocation(student, fix());
      bridge.publishStreamHealth({ expected: true, live: true }, Date.now());
      onHandlers.connect();
      assert.equal(status(), "online");
      assert.equal(live(), "ON");
      bridge.setTracking(false);
      onHandlers.connect();
      assert.equal(status(), "offline");
      assert.equal(live(), "OFF");
      assert.equal(topicCalls("myride/bridge/position_stream").at(-1)[1], "None");
    });

    it("publishes the fix's GPS time and feed_live ON (retained) on each fix", () => {
      bridge.publishStudent(student);
      publishCalls.length = 0;
      bridge.publishStudentLocation(student, fix());
      const [lastFix] = topicCalls("myride/student/900001/last_fix");
      assert.equal(lastFix[1], "2026-01-05T13:00:00.000Z");
      assert.equal(lastFix[2].retain, true);
      const [live] = topicCalls("myride/student/900001/feed_live");
      assert.equal(live[1], "ON");
      assert.equal(live[2].retain, true);
    });

    it("skips last_fix for an unparseable logTime", () => {
      bridge.publishStudent(student);
      publishCalls.length = 0;
      bridge.publishStudentLocation(student, fix({ logTime: "garbage" }));
      assert.equal(topicCalls("myride/student/900001/last_fix").length, 0);
    });

    it("publishes feed_live only on change", () => {
      bridge.publishStudent(student);
      publishCalls.length = 0;
      bridge.publishStudentLocation(student, fix());
      bridge.publishStudentLocation(student, fix({ logTime: "2026-01-05T13:00:30Z" }));
      assert.equal(topicCalls("myride/student/900001/feed_live").length, 1);
      bridge.publishFeedLive(student, false);
      bridge.publishFeedLive(student, false);
      assert.deepEqual(topicCalls("myride/student/900001/feed_live").map((c) => c[1]), ["ON", "OFF"]);
      bridge.publishStudentLocation(student, fix({ logTime: "2026-01-05T13:05:00Z" }));
      assert.deepEqual(topicCalls("myride/student/900001/feed_live").map((c) => c[1]), ["ON", "OFF", "ON"]);
    });

    it("publishFeedLive is a no-op before discovery", () => {
      bridge.publishFeedLive(student, false);
      assert.equal(topicCalls("myride/student/900001/feed_live").length, 0);
    });
  });

  describe("status page snapshot", () => {
    // Fabricated student and bus.
    const student = {
      uniqueId: "900001",
      firstName: "Test",
      lastName: "Student",
      currentRun: { runId: 1, busNumber: "BUS 900", activeVehicle: "BUS 900", isSubstitute: false },
      todaysRuns: [],
    };

    it("counts the discovery configs and devices it published, not legacy clears", () => {
      bridge.publishCredentialStatusDiscovery();
      bridge.publishStreamHealthDiscovery();
      bridge.clearBusDiscovery("BUS 900");
      const before = bridge.snapshot().discovery;
      assert.deepEqual(before, { devices: 1, entities: 3 });
      bridge.publishStudent(student);
      const after = bridge.snapshot().discovery;
      assert.equal(after.devices, 2);
      assert.ok(after.entities > 3);
    });

    it("reports the broker, connection state and last publish time", () => {
      fakeMqttClient.connected = true;
      bridge.publishCredentialStatus(false);
      const snap = bridge.snapshot();
      assert.equal(snap.broker, "localhost");
      assert.equal(snap.port, 1883);
      assert.equal(snap.connected, true);
      assert.ok(Date.parse(snap.lastPublishAt) > 0);
      delete fakeMqttClient.connected;
    });

    it("returns the last payload published to a student's topic", () => {
      bridge.publishStudent(student);
      bridge.publishFeedLive(student, false);
      assert.equal(bridge.studentValue("900001", "feed_live"), "OFF");
      assert.equal(bridge.studentValue("900001", "nope"), null);
    });

    it("expires per-fix values after PER_FIX_EXPIRE_AFTER, like Home Assistant", () => {
      bridge.publishStudent(student);
      bridge.publishFeedLive(student, false);
      bridge._publish("myride/student/900001/eta", "2");
      bridge._publish("myride/student/900001/route_snap_ok", "ON");
      bridge._publish("myride/student/900001/last_fix", "2026-01-05T13:00:00.000Z");
      const later = Date.now() + PER_FIX_EXPIRE_AFTER * 1000 + 1000;
      assert.equal(bridge.studentValue("900001", "eta"), "2");
      assert.equal(bridge.studentValue("900001", "eta", later), null);
      assert.equal(bridge.studentValue("900001", "route_snap_ok", later), null);
      // Not per-fix: kept, as in Home Assistant.
      assert.equal(bridge.studentValue("900001", "last_fix", later), "2026-01-05T13:00:00.000Z");
      assert.equal(bridge.studentValue("900001", "feed_live", later), "OFF");
    });

    it("records Home Assistant's birth message after subscribing on connect", () => {
      const events = [];
      bridge.onEvent = (...e) => events.push(e);
      subscribeCalls.length = 0;
      onHandlers.connect();
      assert.deepEqual(subscribeCalls, ["homeassistant/status"]);
      onHandlers.message("homeassistant/status", Buffer.from("online"));
      const { haStatus } = bridge.snapshot();
      assert.equal(haStatus.state, "online");
      assert.ok(Date.parse(haStatus.at) > 0);
      assert.ok(events.some(([level, category]) => level === "info" && category === "Home Assistant"));
      // Other topics are ignored.
      onHandlers.message("myride/other", Buffer.from("x"));
      assert.equal(bridge.snapshot().haStatus.state, "online");
    });

    it("keeps a late run unfinished while the bus stops and moves without route mode", () => {
      // PM window 15:00–15:30, now 15:31; no route geometry, so only crow-flies
      // distance (and ETA while moving) are published. Regression for #34 review.
      const lateStudent = {
        uniqueId: "900002",
        firstName: "Test",
        currentRun: {
          runId: 31, busNumber: "BUS 900", activeVehicle: "BUS 900", isSubstitute: false,
          myStop: { stopId: 77, name: "TEST ST", lat: 41.5, lng: -72.0, stopTimeMinutes: 915 },
        },
        todaysRuns: [{ runId: 31, busNumber: "BUS 900", activeVehicle: "BUS 900", isSubstitute: false, windowStart: 900, windowEnd: 930 }],
      };
      bridge.publishStudent(lateStudent);
      const rowAt = (speed) => {
        bridge.publishStudentLocation(lateStudent, {
          assetUniqueId: "BUS 900", latitude: 41.51, longitude: -72.0, heading: 180, speed, logTime: new Date().toISOString(),
        });
        const students = describeStudents([lateStudent], {
          nowMinutes: 931,
          readPublished: (id, name) => bridge.studentValue(id, name),
          readServed: (id, runId) => bridge.studentServed(id, runId),
        });
        return StatusModel.todayRows({ students, timeZone: "America/New_York" })[0];
      };
      const moving = rowAt(15);
      assert.equal(moving.status, "Running late");
      assert.match(moving.progress, /^1\.1 km away · ETA \d+ min$/);
      const stopped = rowAt(0);
      assert.equal(stopped.status, "Running late");
      assert.equal(stopped.progress, "1.1 km away");
      assert.equal(rowAt(15).status, "Running late");
    });

    it("reports a served stop only for the run and day it was served on", () => {
      bridge.publishStudent(student);
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
      bridge.stopServedByStudent.set("900001", true);
      bridge.stopOccurrenceByStudent.set("900001", `${today}|1|77`);
      assert.equal(bridge.studentServed("900001", 1), true);
      assert.equal(bridge.studentServed("900001", 2), false);
      bridge.stopOccurrenceByStudent.set("900001", "2020-01-01|1|77");
      assert.equal(bridge.studentServed("900001", 1), false);
      bridge.stopServedByStudent.delete("900001");
      assert.equal(bridge.studentServed("900001", 1), false);
    });

    it("reports a connection drop once, not on every failed retry", () => {
      const events = [];
      bridge.onEvent = (...e) => events.push(e);
      onHandlers.connect();
      onHandlers.close();
      onHandlers.close();
      assert.deepEqual(events.map(([level, category]) => `${level} ${category}`), ["info MQTT", "warn MQTT"]);
    });
  });
});
