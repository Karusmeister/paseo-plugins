import assert from "node:assert/strict";
import test from "node:test";
import { canStep, createHistory, currentOf, replaceCurrent, step, visit } from "../client/nav-history";

type Place = { tab: string; agentId: string | null };
const at = (tab: string, agentId: string | null = null): Place => ({ tab, agentId });

test("back and forward walk the places opened, like an editor's Go Back / Go Forward (fork)", () => {
  let history = createHistory(at("agents"));
  assert.equal(canStep(history, -1), false); assert.equal(canStep(history, 1), false);
  history = visit(history, at("agents", "a1"));
  history = visit(history, at("tokens"));
  assert.equal(visit(history, at("tokens")), history, "the same place again is no step");
  const back = step(history, -1)!;
  assert.deepEqual(currentOf(back), at("agents", "a1"));
  assert.deepEqual(currentOf(step(back, -1)!), at("agents"));
  assert.equal(step(step(back, -1)!, -1), null, "nothing before the first place");
  assert.deepEqual(currentOf(step(back, 1)!), at("tokens"));
  assert.equal(step(history, 1), null, "nothing after the latest place");
});

test("going somewhere new after going back drops the steps ahead, and the oldest go past the limit", () => {
  let history = visit(visit(createHistory(at("agents")), at("board")), at("tokens"));
  history = visit(step(history, -1)!, at("activity"));
  assert.deepEqual(history.entries, [at("agents"), at("board"), at("activity")]);
  assert.equal(canStep(history, 1), false);
  let long = createHistory(at("agents", "0"));
  for (let index = 1; index < 8; index++) long = visit(long, at("agents", String(index)), 5);
  assert.equal(long.entries.length, 5); assert.deepEqual(long.entries[0], at("agents", "3")); assert.equal(long.index, 4);
});

test("a view settling in while the page opens replaces the current place instead of adding a step", () => {
  const history = visit(createHistory(at("agents")), at("board"));
  const settled = replaceCurrent(history, at("board", "a1"));
  assert.deepEqual(settled.entries, [at("agents"), at("board", "a1")]); assert.equal(settled.index, 1);
  assert.equal(replaceCurrent(settled, at("board", "a1")), settled);
});
