import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createScheduleRerun, type RerunTarget } from "../server/schedule-rerun";
import { ScheduleIndex } from "../server/schedules";
import { rerunScheduleRun, rerunnable } from "../shared/schedules";

/**
 * 重新运行 (fork). The daemon answers `schedule/run-once` only when the run has ended and refuses at once what it will not run, so the
 * fake host below holds the answer of an accepted request for the whole wait, like a run in progress.
 */
const TARGET: RerunTarget = { scheduleId: "s1", scheduleStatus: "active", runStatus: "failed", running: false, runIds: ["r-ok", "r-failed"] };
const coded = (message: string, code: string) => Object.assign(new Error(message), { code });
type Reply = Record<string, unknown> | Error | "hold";
function host(script: { runOnce: Reply; inspect?: Array<Reply | "fail"> }) {
  const sent: Array<Record<string, unknown>> = [], inspects = [...(script.inspect ?? [])];
  const request = (message: Record<string, unknown>, responseType: string, timeout = 8000): Promise<Record<string, unknown>> => {
    sent.push({ ...message, responseType });
    if (message.type === "schedule/inspect") {
      const next = inspects.length > 1 ? inspects.shift()! : inspects[0] ?? "fail";
      return next === "fail" || next === "hold" || next instanceof Error ? Promise.reject(next instanceof Error ? next : coded("no answer", "timeout")) : Promise.resolve(next);
    }
    const reply = script.runOnce;
    if (reply instanceof Error) return Promise.reject(reply);
    if (reply !== "hold") return Promise.resolve(reply);
    return new Promise((_resolve, reject) => { setTimeout(() => reject(coded("timed out", "timeout")), timeout).unref(); });
  };
  return { sent, bridge: { request } };
}
const runs = (...list: Array<[string, string]>) => ({ schedule: { id: "s1", runs: list.map(([id, status]) => ({ id, status })) } });
const fast = { waitMs: 120, stepMs: 5 };
const rerunOf = (script: Parameters<typeof host>[0], target: RerunTarget | null = TARGET) => { const fake = host(script); return { ...fake, rerun: createScheduleRerun(async () => target, fake.bridge, fast) }; };

test("a failed run of a live schedule is run once more, and the new run is named as soon as the schedule shows it", async () => {
  const { rerun, sent } = rerunOf({ runOnce: "hold", inspect: [runs(["r-ok", "succeeded"], ["r-failed", "failed"]), runs(["r-ok", "succeeded"], ["r-failed", "failed"], ["r-new", "running"])] });
  const result = await rerun("r-failed");
  assert.deepEqual(result, { status: "started", message: "已开始重新运行", runId: "r-new" });
  rerunScheduleRun.output.parse(result);
  assert.deepEqual(sent[0], { type: "schedule/run-once", scheduleId: "s1", responseType: "schedule/run-once/response" });
  assert.deepEqual(sent.slice(1).map(message => message.type), ["schedule/inspect", "schedule/inspect"], "inspected until the new run appeared, then no more");
});

test("nothing is asked of the daemon for a run that did not fail, an ended schedule, one already running, or a run no file has", async () => {
  const cases: Array<[RerunTarget | null, RegExp]> = [
    [null, /已不存在/],
    [{ ...TARGET, runStatus: "succeeded" }, /只有失败的运行/],
    [{ ...TARGET, runStatus: "running", running: true }, /只有失败的运行/],
    [{ ...TARGET, scheduleStatus: "completed" }, /已结束/],
    [{ ...TARGET, running: true }, /正在运行/],
  ];
  for (const [target, message] of cases) {
    const { rerun, sent } = rerunOf({ runOnce: "hold" }, target);
    const result = await rerun("r-failed");
    assert.equal(result.status, "failed"); assert.match(result.message, message); assert.equal(result.runId, null);
    assert.deepEqual(sent, []);
  }
  const unreadable = host({ runOnce: "hold" });
  const result = await createScheduleRerun(async () => { throw new Error("EACCES"); }, unreadable.bridge, fast)("r-failed");
  assert.equal(result.status, "failed"); assert.match(result.message, /无法读取/); assert.deepEqual(unreadable.sent, []);
});

test("a paused schedule can be re-run: the daemon runs it once without resuming it", async () => {
  const { rerun, sent } = rerunOf({ runOnce: "hold", inspect: [runs(["r-failed", "failed"], ["r-new", "running"])] }, { ...TARGET, scheduleStatus: "paused" });
  assert.equal((await rerun("r-failed")).status, "started");
  assert.equal(sent[0]!.type, "schedule/run-once");
});

test("the daemon's refusals are said in the page's words; an unknown one is quoted", async () => {
  const refusals: Array<[string, RegExp]> = [
    ["Schedule s1 is already running", /正在运行/],
    ["Schedule s1 is already completed", /已结束/],
    ["Schedule not found: s1", /已不存在/],
    ["Working directory /gone no longer exists", /Paseo 拒绝了重新运行：Working directory \/gone no longer exists/],
  ];
  for (const [error, message] of refusals) {
    const { rerun } = rerunOf({ runOnce: coded(error, "rejected"), inspect: ["fail"] });
    const result = await rerun("r-failed");
    assert.equal(result.status, "failed", error); assert.match(result.message, message);
  }
  // Never sent (the bridge was full or closed for good): nothing ran, and the message says the request did not go out.
  for (const code of ["busy", "disposed"]) {
    const result = await rerunOf({ runOnce: coded("桥接忙", code), inspect: ["fail"] }).rerun("r-failed");
    assert.equal(result.status, "failed"); assert.match(result.message, /没有发给 Paseo：桥接忙/);
  }
});

test("a request the daemon took but whose run was not seen in time is reported as requested, never as failed", async () => {
  // Inspecting fails throughout (a slow host): the wait runs out with the request still held.
  const slow = await rerunOf({ runOnce: "hold", inspect: ["fail"] }).rerun("r-failed");
  assert.deepEqual(slow, { status: "requested", message: "已请求重新运行，稍后会出现在列表中。", runId: null });
  // The host session closed after the request went out: it may have been taken.
  const closed = await rerunOf({ runOnce: coded("session closed", "closed"), inspect: ["fail"] }).rerun("r-failed");
  assert.equal(closed.status, "requested"); assert.match(closed.message, /请先查看列表再重试/);
});

test("a run that ends within the wait is named from the daemon's own answer, with how it ended", async () => {
  const again = await rerunOf({ runOnce: runs(["r-failed", "failed"], ["r-new", "failed"]), inspect: ["fail"] }).rerun("r-failed");
  assert.deepEqual(again, { status: "started", message: "重新运行再次失败", runId: "r-new" });
  const done = await rerunOf({ runOnce: runs(["r-failed", "failed"], ["r-new", "succeeded"]), inspect: ["fail"] }).rerun("r-failed");
  assert.deepEqual(done, { status: "started", message: "重新运行已经结束", runId: "r-new" });
  // An answer that names no new run (a schedule the daemon answered for without recording one) is not called started.
  assert.equal((await rerunOf({ runOnce: runs(["r-failed", "failed"]), inspect: ["fail"] }).rerun("r-failed")).status, "requested");
});

test("a second request for the same schedule while the first is being confirmed is refused without asking the daemon again", async () => {
  const { rerun, sent } = rerunOf({ runOnce: "hold", inspect: ["fail"] });
  const first = rerun("r-failed");
  await new Promise(resolve => setTimeout(resolve, 10));
  const second = await rerun("r-failed");
  assert.equal(second.status, "failed"); assert.match(second.message, /正在运行/);
  assert.equal((await first).status, "requested");
  assert.equal(sent.filter(message => message.type === "schedule/run-once").length, 1);
  // Once the first is settled the schedule can be asked again.
  assert.equal((await rerun("r-failed")).status, "requested");
  assert.equal(sent.filter(message => message.type === "schedule/run-once").length, 2);
});

test("the index locates a run in its live schedule file: status, a run in progress and the runs it has now", async () => {
  const root = await mkdtemp(join(tmpdir(), "observatory-rerun-"));
  const home = join(root, "home"), data = join(root, "data");
  await mkdir(join(home, "schedules"), { recursive: true }); await mkdir(data, { recursive: true });
  const at = (minute: number) => new Date(Date.parse("2026-11-30T12:00:00.000Z") + minute * 60_000).toISOString();
  const stored = (id: string, status: string, list: Array<[string, string]>) => ({ id, name: "SM", prompt: "go", cadence: { type: "cron", expression: "0 13,19 * * *", timezone: "Europe/Warsaw" },
    target: { type: "new-agent", config: { provider: "claude", cwd: "/work" } }, status, nextRunAt: null, lastRunAt: null, maxRuns: null,
    runs: list.map(([runId, runStatus], index) => ({ id: runId, scheduledFor: at(index), startedAt: at(index), endedAt: runStatus === "running" ? null : at(index + 1), status: runStatus, agentId: null, output: null, error: runStatus === "failed" ? "API Error" : null })) });
  await writeFile(join(home, "schedules", "s1.json"), JSON.stringify(stored("s1", "active", [["r-ok", "succeeded"], ["r-failed", "failed"]])));
  await writeFile(join(home, "schedules", "s2.json"), JSON.stringify(stored("s2", "paused", [["q-failed", "failed"], ["q-live", "running"]])));
  const index = new ScheduleIndex({ home, dataDirectory: data, directory: { agents: [], digest: "d", async refresh() {} }, log: () => {} });
  try {
    assert.deepEqual(await index.locate("r-failed"), { scheduleId: "s1", scheduleStatus: "active", runStatus: "failed", running: false, runIds: ["r-ok", "r-failed"] });
    assert.deepEqual(await index.locate("q-failed"), { scheduleId: "s2", scheduleStatus: "paused", runStatus: "failed", running: true, runIds: ["q-failed", "q-live"] });
    assert.equal(await index.locate("gone"), null);
    // The file is read again on every call: a schedule deleted since the page loaded is no longer found.
    await rm(join(home, "schedules", "s1.json"));
    assert.equal(await index.locate("r-failed"), null);
  } finally { await index.close(); await rm(root, { recursive: true, force: true }); }
});

test("the button is offered for a failed run whose schedule Paseo can still run", () => {
  const failed = { status: "failed", source: "schedule" } as const;
  assert.equal(rerunnable(failed, { status: "active" }), true);
  assert.equal(rerunnable(failed, { status: "paused" }), true);
  assert.equal(rerunnable(failed, { status: "completed" }), false, "Paseo refuses an ended schedule");
  assert.equal(rerunnable(failed, { status: "deleted" }), false);
  assert.equal(rerunnable(failed, undefined), false);
  assert.equal(rerunnable({ status: "failed", source: "ledger" }, { status: "active" }), false, "a run only the ledger still has: its schedule file is gone");
  for (const status of ["succeeded", "running", "unknown"] as const) assert.equal(rerunnable({ status, source: "schedule" }, { status: "active" }), false);
});
