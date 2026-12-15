// Writes added after v20.0: priority, official repeat methods and sync
// requests. Each runs through the modular bridge and the packaged plugin.js.
process.env.TZ = "America/Chicago";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { runBoth, writes } = require(path.join(__dirname, "..", "test", "fixtures", "upstream", "v20", "harness.js"));

const sides = (both) => [both.modular, both.packaged];
const log = (side) => writes(side.calls).map((call) => [call.method, ...call.args]);

test("priority names are written as the app's numbers", async () => {
  for (const [priority, stored] of [["low", 1], ["medium", 2], ["high", 3], [null, null]]) {
    const one = await runBoth("task.update", { taskId: "fx-day-today", priority });
    const bulk = await runBoth("task.bulkUpdate", { updates: [{ taskId: "fx-day-today", priority }] });
    for (const side of [...sides(one), ...sides(bulk)]) {
      assert.deepEqual(log(side), [["updateTask", "fx-day-today", { priority: stored }, { isIgnoreShortSyntax: true }]]);
    }
  }
});

test("an unknown priority is refused before anything is written", async () => {
  const runs = [
    await runBoth("task.update", { taskId: "fx-day-today", priority: "urgent" }),
    await runBoth("task.update", { taskId: "fx-day-today", priority: 2 }),
    await runBoth("task.create", { title: "Fixture", priority: "urgent" }),
    await runBoth("task.createWithSubtasks", { title: "Fixture", subtasks: [{ title: "a" }, { title: "b", priority: "urgent" }] }),
  ];
  for (const side of runs.flatMap(sides)) {
    assert.equal(side.error.code, "INVALID_REQUEST");
    assert.deepEqual(log(side), []);
  }
});

test("creation sets priority after the task exists and reports a failure next to its id", async () => {
  const ok = await runBoth("task.create", { title: "Fixture", priority: "high" });
  for (const side of sides(ok)) {
    assert.deepEqual(side.result, { taskId: "fx-created-1" });
    assert.deepEqual(log(side).map((c) => c[0]), ["addTask", "updateTask"]);
    assert.equal("priority" in log(side)[0][1], false);
    assert.deepEqual(log(side)[1], ["updateTask", "fx-created-1", { priority: 3 }]);
  }
  const updateTask = async () => {
    throw new Error("refused");
  };
  const failed = await runBoth("task.create", { title: "Fixture", priority: "high" }, { updateTask });
  for (const side of sides(failed)) {
    assert.deepEqual(side.result, { taskId: "fx-created-1", priorityError: { code: "PRIORITY_FAILED", message: "refused" } });
  }
  const tree = await runBoth("task.createWithSubtasks", { title: "Fixture", priority: "low", subtasks: [{ title: "a", priority: "medium" }] }, { updateTask });
  for (const side of sides(tree)) {
    assert.deepEqual(side.result.priorityErrors.map((e) => e.taskId), ["fx-created-1", "fx-created-2"]);
  }
});

test("backlog placement is refused by the plugin", async () => {
  for (const side of sides(await runBoth("task.update", { taskId: "fx-day-today", isBacklog: true }))) {
    assert.equal(side.error.code, "UNSUPPORTED_ACTION");
    assert.deepEqual(log(side), []);
  }
});

function repeatApi(extra = {}) {
  const seen = [];
  return {
    seen,
    overrides: {
      addTaskRepeatCfg: async (...args) => {
        seen.push(["add", ...JSON.parse(JSON.stringify(args))]);
        return "fx-cfg";
      },
      updateTaskRepeatCfg: async (...args) => {
        seen.push(["update", ...JSON.parse(JSON.stringify(args))]);
      },
      ...extra,
    },
  };
}

test("a built schedule uses the official repeat methods, not a dispatch", async () => {
  const { seen, overrides } = repeatApi();
  const schedule = { quickSetting: "CUSTOM", repeatCycle: "DAILY", repeatEvery: 3, repeatFromCompletionDate: true };
  for (const side of sides(await runBoth("task.setRecurrence", { taskId: "fx-day-today", schedule }, overrides))) {
    assert.deepEqual(side.result, { repeatCfgId: "fx-cfg", created: true, via: "plugin" });
    assert.deepEqual(log(side), []);
  }
  assert.deepEqual(seen, [["add", "fx-day-today", schedule], ["add", "fx-day-today", schedule]]);

  seen.length = 0;
  const task = { id: "fx-r", repeatCfgId: "fx-repeat-daily" };
  const withTask = { ...overrides, getTasks: async () => [task] };
  for (const side of sides(await runBoth("task.updateRecurrence", { taskId: "fx-r", schedule: { repeatUntilDay: null } }, withTask))) {
    assert.deepEqual(side.result, { repeatCfgId: "fx-repeat-daily", updated: true, via: "plugin" });
  }
  assert.deepEqual(seen[0], ["update", "fx-repeat-daily", { repeatUntilDay: null }]);
});

test("without the repeat methods nothing is created or changed", async () => {
  const runs = [
    await runBoth("task.setRecurrence", { taskId: "fx-day-today", schedule: { quickSetting: "DAILY" } }),
    await runBoth("task.updateRecurrence", { taskId: "fx-day-today", schedule: { isPaused: true } }),
    await runBoth("task.create", { title: "Fixture", repeatSchedule: { quickSetting: "DAILY" } }),
  ];
  for (const side of runs.flatMap(sides)) {
    assert.equal(side.error.code, "UNSUPPORTED_ACTION");
    assert.deepEqual(log(side), []);
  }
});

test("app refusals keep their code; an unclear failure is OUTCOME_UNKNOWN", async () => {
  for (const [message, code] of [
    ["INVALID_INPUT: Subtasks cannot repeat", "INVALID_REQUEST"],
    ["UNSUPPORTED_FIELD: Field(s) cannot be set", "UNSUPPORTED_FIELD"],
    ["Repeat config was not saved", "OUTCOME_UNKNOWN"],
  ]) {
    const { overrides } = repeatApi({
      addTaskRepeatCfg: async () => {
        throw new Error(message);
      },
    });
    for (const side of sides(await runBoth("task.setRecurrence", { taskId: "fx-day-today", schedule: { quickSetting: "DAILY" } }, overrides))) {
      assert.equal(side.error.code, code);
    }
    for (const side of sides(await runBoth("task.create", { title: "Fixture", repeatSchedule: { quickSetting: "DAILY" } }, overrides))) {
      assert.equal(side.result.taskId, "fx-created-1");
      assert.equal(side.result.recurrenceError.code, code);
    }
  }
});

test("a weekly repeat without weekdays takes the created task's day", async () => {
  const weekly = { quickSetting: "CUSTOM", repeatCycle: "WEEKLY", repeatEvery: 2 };
  // 2026-11-12 is a Thursday; the fixture's logical day is Monday 2026-11-09.
  for (const [payload, day] of [
    [{ dueDate: "2026-11-12" }, "thursday"],
    [{ dueDate: "2026-11-12", dueTime: "23:30" }, "thursday"],
    [{}, "monday"],
  ]) {
    const { seen, overrides } = repeatApi();
    const both = await runBoth("task.create", { title: "Fixture", ...payload, repeatSchedule: weekly }, overrides);
    for (const side of sides(both)) assert.equal(side.result.repeatCfgId, "fx-cfg");
    for (const call of seen) assert.deepEqual(call, ["add", "fx-created-1", { ...weekly, [day]: true }]);
    assert.equal(seen.length, 2);
  }
});

test("recurrence reads report what the plugin can write", async () => {
  const { overrides } = repeatApi();
  for (const side of sides(await runBoth("task.listRecurrences", {}, overrides))) {
    assert.ok(side.result.writableFields.plugin.includes("repeatUntilDay"));
    assert.deepEqual(side.result.writableFields.plugin, side.result.writableFields.localRest);
  }
});

test("summaries show priority by name for both stored encodings", async () => {
  const tasks = [3, "low", null].map((priority, i) => ({ id: `p${i}`, title: `p${i}`, priority, tagIds: [], subTaskIds: [] }));
  for (const side of sides(await runBoth("task.findUnscheduledActive", {}, { getTasks: async () => tasks }))) {
    assert.deepEqual(side.result.tasks.map((t) => t.priority), ["high", "low", null]);
  }
});

test("trigger_sync only confirms the request", async () => {
  let calls = 0;
  for (const side of sides(await runBoth("bridge.triggerSync", {}, { triggerSync: async () => void calls++ }))) {
    assert.equal(side.result.requested, true);
    assert.equal(side.result.finished, true);
    assert.match(side.result.note, /does not report whether/);
  }
  assert.equal(calls, 2);
  for (const side of sides(await runBoth("bridge.triggerSync", {}))) assert.equal(side.error.code, "UNSUPPORTED_ACTION");
  // The packaged harness fires timers at once, which stands in for a slow sync.
  const slow = await runBoth("bridge.triggerSync", {}, { triggerSync: () => new Promise((resolve) => setTimeout(resolve, 50)) });
  assert.equal(slow.packaged.result.finished, false);
});
