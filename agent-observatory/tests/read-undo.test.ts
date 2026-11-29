import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { READ_UNDO_MS, flushRead, heldReceipt, holdRead, readUndoState, settleReads, subscribeReadUndo, undoRead, type HeldRead } from "../client/read-undo";
import { acknowledgement, applyReadReceipt, applyTelemetry, completionReadState, isUnreadCompletion, knownCompletionAt, normalizeAgent } from "../shared/model";
import type { ReadReceipt } from "../shared/read-state";

const completed = "2026-09-17T12:10:00.000Z", prompted = "2026-09-17T12:00:00.000Z";
const receiptOf = (agentId: string, completionAt = completed): ReadReceipt => ({ agentId, completionAt, lastUserMessageAt: prompted, readAt: "2026-09-17T12:12:00.000Z" });
function deferred() { let resolve!: () => void, reject!: (error: Error) => void; const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setImmediate(resolve));
/** A mark as the detail holds it, recording what happens to it; `gate` keeps its request unanswered, `refused` is the server's no. */
function mark(agentId: string, log: string[], options: { scope?: string; gate?: Promise<void>; refused?: boolean } = {}): HeldRead {
  return { scope: options.scope ?? "page", agentId, receipt: receiptOf(agentId),
    commit: async () => { log.push(`sent:${agentId}`); await options.gate; log.push(`answered:${agentId}`); return !options.refused; }, revert: () => { log.push(`reverted:${agentId}`); } };
}
/** The answer is applied, then the receipt goes one task later (the cache tells the pages of the server's receipt on a timer). */
async function answered(t: { mock: { timers: { tick(ms: number): void } } }) { await tick(); t.mock.timers.tick(0); await tick(); }

test("a held mark reads as read at once, is sent when the time is up, and keeps its receipt until the answer is applied", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const log: string[] = [], gate = deferred();
  let changes = 0; const unsubscribe = subscribeReadUndo(() => { changes++; });
  try {
    assert.deepEqual(readUndoState(), { held: null, receipts: [] });
    const id = holdRead(mark("a", log, { gate: gate.promise }));
    assert.deepEqual(readUndoState(), { held: { id, scope: "page", agentId: "a" }, receipts: [receiptOf("a")] });
    assert.equal(changes, 1);
    t.mock.timers.tick(READ_UNDO_MS - 1);
    assert.deepEqual(log, [], "nothing is sent while it can be undone");
    t.mock.timers.tick(1);
    assert.deepEqual(log, ["sent:a"]);
    assert.deepEqual(readUndoState(), { held: null, receipts: [receiptOf("a")] }, "the popup is gone; the row does not flip back to unread while the request is out");
    assert.equal(undoRead(id), false, "too late to undo");
    gate.resolve(); await tick();
    assert.deepEqual(log, ["sent:a", "answered:a"]);
    assert.deepEqual(readUndoState().receipts, [receiptOf("a")], "still read while the server's receipt is on its way to the pages");
    t.mock.timers.tick(0); await tick();
    assert.deepEqual(readUndoState(), { held: null, receipts: [] });
  } finally { unsubscribe(); }
});

test("undo takes the mark back: nothing is sent, the page is put back, the receipt goes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const log: string[] = [];
  const id = holdRead(mark("a", log));
  t.mock.timers.tick(READ_UNDO_MS - 1);
  assert.equal(undoRead(id), true);
  assert.deepEqual(log, ["reverted:a"]);
  assert.deepEqual(readUndoState(), { held: null, receipts: [] });
  t.mock.timers.tick(READ_UNDO_MS); await answered(t);
  assert.deepEqual(log, ["reverted:a"], "the timer of a mark taken back sends nothing");
  assert.equal(undoRead(id), false, "only once");
});

test("only one mark is held: the next one sends the one before, and only the latest can be undone", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const log: string[] = [], gate = deferred();
  const first = holdRead(mark("a", log, { gate: gate.promise }));
  t.mock.timers.tick(2000);
  const second = holdRead(mark("b", log));
  assert.deepEqual(log, ["sent:a"], "read and next: the result before is settled when the next is marked");
  assert.deepEqual(readUndoState().receipts.map(receipt => receipt.agentId), ["a", "b"], "both read while one is out and one held");
  assert.equal(readUndoState().held?.agentId, "b");
  assert.equal(undoRead(first), false);
  t.mock.timers.tick(READ_UNDO_MS - 1);
  assert.deepEqual(log, ["sent:a"], "the second has its own full time");
  assert.equal(undoRead(second), true);
  gate.resolve(); await answered(t);
  assert.deepEqual(log, ["sent:a", "reverted:b", "answered:a"]);
  assert.deepEqual(readUndoState(), { held: null, receipts: [] });
});

test("a view going away sends its own held mark only; settling waits for every answer and says whether the marks stand", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const log: string[] = [], gate = deferred();
  /** Settling, with the task its receipts go on run for it. */
  const settle = async () => { const settling = settleReads(); await answered(t); return settling; };
  holdRead(mark("a", log, { scope: "panel" }));
  flushRead("page");
  assert.equal(log.length, 0, "another view's mark stays held");
  flushRead("panel");
  assert.deepEqual(log, ["sent:a"], "sent in the same call, before the view is gone");
  assert.equal(await settle(), true);
  // Archiving waits for the mark it relies on, and learns that the server refused it.
  holdRead(mark("b", log, { gate: gate.promise, refused: true }));
  let settled: boolean | null = null; const settling = settleReads().then(read => { settled = read; });
  await answered(t);
  assert.deepEqual([log.at(-1), settled, readUndoState().receipts.length], ["sent:b", null, 1]);
  gate.resolve(); await answered(t); await settling;
  assert.equal(settled, false, "that result is not read: nothing is archived");
  assert.deepEqual(readUndoState(), { held: null, receipts: [] });
  // A commit that rejects or throws outright still ends its mark, as refused.
  holdRead({ ...mark("c", log), commit: async () => { throw new Error("offline"); } });
  assert.equal(await settle(), false);
  holdRead({ ...mark("d", log), commit: () => { throw new Error("not even sent"); } });
  assert.equal(await settle(), false);
  assert.deepEqual(readUndoState(), { held: null, receipts: [] });
  assert.equal(await settleReads(), true, "nothing held: nothing to wait for");
});

test("the receipt a mark is held with makes the pages read it as read: a result, a reply that asks, on a slow device clock too", () => {
  const source = { id: "done", status: "idle", lastUserMessageAt: prompted, attentionReason: "finished", attentionTimestamp: completed, requiresAttention: true };
  const result = normalizeAgent(source);
  assert.deepEqual([completionReadState(result), acknowledgement(result)], ["unread", "result"]);
  // The device's clock is a minute behind the host that stamped the completion.
  const slow = Date.parse(completed) - 60_000;
  for (const now of [Date.parse(completed) + 120_000, slow]) {
    const receipt = heldReceipt(result, knownCompletionAt(result)!, now), shown = applyReadReceipt(result, receipt);
    assert.deepEqual([completionReadState(shown), isUnreadCompletion(shown), acknowledgement(shown)], ["read", false, null], String(now));
    assert.equal(Date.parse(receipt.readAt) >= Date.parse(completed), true);
  }
  assert.deepEqual(heldReceipt(result, completed, Date.parse("2026-09-17T12:12:00.000Z")), receiptOf("done"), "the very receipt the server stores");
  // 待回复: the host's token is what the server stores the receipt for.
  const asks = applyTelemetry(normalizeAgent({ ...source, id: "q" }), { outcome: "completed", turnStartedAt: prompted, turnEndedAt: completed, replyAt: completed, replyAsks: true });
  assert.deepEqual([asks.status, acknowledgement(asks)], ["idle", "question"]);
  const opened = applyReadReceipt(asks, heldReceipt(asks, asks.attentionTimestamp!, slow));
  assert.deepEqual([opened.status, opened.requiresAttention, acknowledgement(opened)], ["idle", false, null]);
  // Taken back, or refused by the server: without the receipt the page shows it unread again.
  assert.equal(acknowledgement(applyReadReceipt(result, null)), "result");
  // A turn since: the held receipt of the earlier result does not hide the new one.
  const next = normalizeAgent({ ...source, lastUserMessageAt: "2026-09-17T12:20:00.000Z", attentionTimestamp: "2026-09-17T12:30:00.000Z" });
  assert.equal(completionReadState(applyReadReceipt(next, heldReceipt(result, completed))), "unread");
});

test("the detail holds 标记已读 for undo and sends 知道了 at once; archiving and quick replies settle held marks first", async () => {
  const [detail, dashboard, replies, toast, inspector] = await Promise.all(["agent-detail.tsx", "dashboard.tsx", "quick-replies.tsx", "read-undo-toast.tsx", "agent-inspector.tsx"]
    .map(name => readFile(new URL(`../client/${name}`, import.meta.url), "utf8")));
  assert.match(detail, /kind !== "problem" && undoScope/, "only 标记已读, and only where a popup can offer the undo");
  assert.match(detail, /holdRead\(\{ scope: undoScope!, agentId: agent\.id, receipt: held, commit: send,/);
  assert.match(detail, /if \(!await settleReads\(\)\) return; await paseo\.agents\.ref\(agent\.id\)\.archive\(\)/, "an archived Agent counts as read only by its receipt");
  assert.match(dashboard, /if \(!await settleReads\(\)\) \{ setArchivingMarked\(false\); return; \}\s+const plan = confirmArchive\(/);
  assert.match(replies, /settleReads\(\)\.then\(\(\) => markRead\(input\)\)/, "a quick reply starts the next turn: the held mark goes first");
  assert.match(dashboard, /new Map\(\[\.\.\.\(readReceipts \?\? \[\]\), \.\.\.heldReads\]\.map\(receipt => \[receipt\.agentId, receipt\]\)\)/, "the list reads the held mark as read: it goes over the server's receipt");
  assert.match(inspector, /receipt = heldReads\.find\(item => item\.agentId === agentId\) \?\? receipts\.data\?\.receipts\.find\(/, "so does the panel");
  assert.match(toast, /useEffect\(\(\) => \(\) => flushRead\(scope\), \[scope\]\)/, "a view that closes sends its mark");
  assert.match(toast, /if \(!foreground\) flushRead\(\)/, "so does the app going to the background");
  for (const [name, source] of [["dashboard", dashboard], ["inspector", inspector]] as const) assert.match(source, /<ReadUndoScope theme=\{theme\}/, `${name} shows the popup`);
});
