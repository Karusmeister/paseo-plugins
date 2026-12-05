import { t } from "../shared/text";
import type { ScheduleRerunResult } from "../shared/schedules";
import { bridgeErrorCode, type ProviderBridge } from "./provider-subagents";

/**
 * 重新运行 (fork): one more run of a failed run's schedule, asked of the daemon as `schedule/run-once` over the plugin's own session
 * (the request Paseo's CLI and 计划 page send; it leaves `nextRunAt` and the run limit alone).
 *
 * The daemon answers that request only when the run has ended (its `runOnce` awaits the whole run), which can be many minutes later,
 * and a refusal (ended schedule, one already running, unknown id) comes back at once. So the answer is not waited for: after sending,
 * the schedule is inspected until a run it did not have before appears, for `waitMs` at most. The late answer is dropped by the bridge.
 */
type Bridge = Pick<ProviderBridge, "request">;
/** What the schedule files say about a run, read right before asking (see `ScheduleIndex.locate`). */
export interface RerunTarget {
  scheduleId: string; scheduleStatus: "active" | "paused" | "completed"; runStatus: "running" | "succeeded" | "failed";
  /** The schedule has a run in progress: the daemon would refuse a second one. */ running: boolean;
  /** Every run the schedule has now; the new one is the one not among them. */ runIds: readonly string[];
}
export interface RerunOptions { waitMs?: number; stepMs?: number; sleep?(ms: number): Promise<void> }

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);
const pause = (ms: number) => new Promise<void>(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

/** The newest run of an inspected schedule that `known` does not list, with how it stands. */
function newRun(schedule: unknown, known: ReadonlySet<string>): { id: string; status: string } | null {
  const runs = record(schedule).runs;
  if (!Array.isArray(runs)) return null;
  for (let index = runs.length - 1; index >= 0; index--) {
    const run = record(runs[index]);
    if (typeof run.id === "string" && run.id && !known.has(run.id)) return { id: run.id.slice(0, 120), status: typeof run.status === "string" ? run.status : "running" };
  }
  return null;
}

export function createScheduleRerun(locate: (runId: string) => Promise<RerunTarget | null>, bridge: Bridge, options: RerunOptions = {}) {
  const waitMs = options.waitMs ?? 6000, stepMs = options.stepMs ?? 400, sleep = options.sleep ?? pause;
  // One request per schedule at a time: a second tap, or a second device, while the first is still being confirmed.
  const asking = new Set<string>();
  const failed = (message: string): ScheduleRerunResult => ({ status: "failed", message: message.slice(0, 400), runId: null });
  const began = (run: { id: string; status: string }): ScheduleRerunResult => ({ status: "started", runId: run.id,
    message: run.status === "failed" ? t("serverSchedules.rerunFailedAgain") : run.status === "succeeded" ? t("serverSchedules.rerunFinished") : t("serverSchedules.rerunStarted") });

  return async function rerun(runId: string): Promise<ScheduleRerunResult> {
    let target: RerunTarget | null;
    try { target = await locate(runId); } catch { return failed(t("serverSchedules.rerunUnreadable")); }
    if (!target) return failed(t("serverSchedules.rerunScheduleGone"));
    if (target.runStatus !== "failed") return failed(t("serverSchedules.rerunNotFailed"));
    if (target.scheduleStatus === "completed") return failed(t("serverSchedules.rerunEnded"));
    if (target.running || asking.has(target.scheduleId)) return failed(t("serverSchedules.rerunAlreadyRunning"));
    const scheduleId = target.scheduleId, known = new Set(target.runIds);
    asking.add(scheduleId);
    try {
      const answer: { settled: { payload: Record<string, unknown> } | { error: unknown } | null } = { settled: null };
      const answered = bridge.request({ type: "schedule/run-once", scheduleId }, "schedule/run-once/response", waitMs)
        .then(payload => { answer.settled = { payload }; }, error => { answer.settled = { error }; });
      // The bridge settles the request at `waitMs` at the latest; the count only bounds a bridge that never would.
      for (let tries = Math.ceil(waitMs / stepMs) + 2; tries > 0 && !answer.settled; tries--) {
        await Promise.race([answered, sleep(stepMs)]);
        if (answer.settled) break;
        const seen = await bridge.request({ type: "schedule/inspect", scheduleId }, "schedule/inspect/response", Math.min(waitMs, 2500))
          .then(payload => newRun(payload.schedule, known), () => null);
        if (seen) return began(seen);
      }
      const settled = answer.settled;
      // No answer and no new run within the wait: asked, not confirmed.
      if (!settled) return { status: "requested", message: t("serverSchedules.rerunRequested"), runId: null };
      // Answered within the wait: the run already ended (a missing working directory fails in milliseconds).
      if ("payload" in settled) { const run = newRun(settled.payload.schedule, known); return run ? began(run) : { status: "requested", message: t("serverSchedules.rerunRequested"), runId: null }; }
      const code = bridgeErrorCode(settled.error), text = errorText(settled.error);
      // A run in progress: the daemon holds its answer until the run ends, so the wait running out is the expected path.
      if (code === "timeout") return { status: "requested", message: t("serverSchedules.rerunRequested"), runId: null };
      if (code === "closed") return { status: "requested", message: t("serverSchedules.rerunUnconfirmed"), runId: null };
      if (code !== "rejected") return failed(t("serverSchedules.rerunNotSent", { value1: text }));
      if (/already running/i.test(text)) return failed(t("serverSchedules.rerunAlreadyRunning"));
      if (/already completed/i.test(text)) return failed(t("serverSchedules.rerunEnded"));
      if (/not found/i.test(text)) return failed(t("serverSchedules.rerunScheduleGone"));
      return failed(t("serverSchedules.rerunRefused", { value1: text }));
    } finally { asking.delete(scheduleId); }
  };
}
