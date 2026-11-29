// Drives the web app's real session tracker (src/lib/tracker.js: createTracker + sessionDoc) through a full
// visit against the emulator, so the exact client payloads are checked by firestore.rules (now: locked, all denied).
// Run with the other rules tests: `npm install && npm test` in this folder.
import { readFileSync } from "node:fs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { addDoc, collection, doc, getDoc, setDoc, serverTimestamp, Timestamp } from "firebase/firestore";
import { createTracker, sessionDoc, newSid, emptyStats } from "../../src/lib/tracker.js";
import { buildPayload, emptyAnswers } from "../../src/lib/validate.js";

const env = await initializeTestEnvironment({
  projectId: "demo-champus-client",
  firestore: {
    rules: readFileSync(new URL("../../firestore.rules", import.meta.url), "utf8"),
    host: "127.0.0.1",
    port: 8080,
  },
});
after(() => env.cleanup());
const anon = env.unauthenticatedContext().firestore();

const noTimers = { setTimeout: () => 0, clearTimeout: () => {} };

// A tracker whose writes go to the emulator as the anonymous booth visitor, recording every outcome.
function visitor(saved = null, sid = newSid()) {
  const outcomes = [];
  const store = { value: saved };
  const tracker = createTracker({
    load: () => store.value,
    save: (v) => { store.value = structuredClone(v); },
    makeSid: () => sid,
    timers: noTimers,
    async write(id, stats, { create }) {
      const data = sessionDoc(stats, { create, now: Date.now(), serverTimestamp, timestampFromMillis: Timestamp.fromMillis });
      try {
        await (create ? setDoc(doc(anon, "sessions", id), data) : setDoc(doc(anon, "sessions", id), data, { merge: true }));
        outcomes.push(create ? "create" : "update");
      } catch (err) {
        outcomes.push(`${create ? "create" : "update"} denied`);
        throw err;
      }
    },
  });
  const step = async (...events) => { for (const e of events) tracker.record(e); await tracker.flush(); };
  return { tracker, step, outcomes, store };
}

// withSecurityRulesDisabled resolves to void, so read the doc out through a closure.
async function stored(id) {
  let data;
  await env.withSecurityRulesDisabled(async (ctx) => { data = (await getDoc(doc(ctx.firestore(), "sessions", id))).data(); });
  return data;
}
const screen = (id) => ({ type: "screen", id });


// LOCKED (2026-11-29): the project is finished and firestore.rules deny every public create/update on
// sessions and responses. These tests drive the real client code and check that nothing gets through.
// Before the lockdown they asserted the opposite (every client write accepted); see git history.

test("locked: every tracker write during a full visit is denied and no session doc is stored", async () => {
  const v = visitor();
  await v.step(screen("s0"));
  await v.step(screen("s1"), { type: "infoOpen", id: "futsal" }, { type: "infoSelect", id: "futsal" });
  for (const id of ["s2", "s3", "s3_1", "s4", "s6", "s7", "s8", "s9"]) await v.step(screen(id));
  await v.step({ type: "submitAttempt" }, { type: "submitted" }, screen("s10"), { type: "instagram", where: "done" });
  for (let n = 1; n <= 11; n++) await v.step(screen(`l${n}`));

  assert.ok(v.outcomes.length > 0);
  assert.deepEqual(v.outcomes.filter((o) => !o.includes("denied")), []);
  // The tracker alternates create/update on permission-denied; both kinds must have been tried and refused.
  assert.ok(v.outcomes.includes("create denied") && v.outcomes.includes("update denied"));
  assert.equal(await stored(v.tracker.state().sid), undefined);
});

test("locked: a session created before the lockdown cannot be advanced and stays unchanged", async () => {
  const sid = newSid();
  const before = emptyStats();
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "sessions", sid),
    sessionDoc(before, { create: true, now: Date.now(), serverTimestamp, timestampFromMillis: Timestamp.fromMillis })));
  const v = visitor({ sid, created: true, stats: before }, sid);
  await v.step(screen("s1"));
  await v.tracker.flush();          // the retry flips to create, which is refused as well
  await v.step(screen("s2"));
  assert.deepEqual(v.outcomes.filter((o) => !o.includes("denied")), []);
  const d = await stored(sid);
  assert.equal(d.lastScreen, before.lastScreen);
  assert.equal(d.maxSurveyStep, before.maxSurveyStep);
});

test("locked: a survey response built by the app is denied", async () => {
  const answers = {
    ...emptyAnswers(), activities: ["book-club", "other"], activityOther: "보드게임", days: ["tue"],
    participation: "regular", seekingFaithCommunity: true, comment: "e2e", name: "테스트",
    department: "테스트학과", studentId: "00", phone: "010-0000-0000",
  };
  // Same shape as submitResponse() in src/lib/firebase.js.
  const data = { schemaVersion: 1, ...buildPayload(answers), createdAt: serverTimestamp(), expireAt: Timestamp.fromMillis(Date.now() + 365 * 86_400_000) };
  await assert.rejects(addDoc(collection(anon, "responses"), data), (err) => err?.code === "permission-denied");
});
