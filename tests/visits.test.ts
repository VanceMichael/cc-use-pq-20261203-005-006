import test from "node:test";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { digest } from "../src/core/values.js";
import type { Actor } from "../src/core/values.js";
import {
  actors, byKind, collected, exceptional, north, origin,
} from "../src/operations/example.js";
import type { Packet } from "../src/field/roster.js";
import type { Appointment } from "../src/field/visits.js";
import { visitBoardView, visitDetailView, scheduleBoardView, closureDetailView } from "../src/operations/visits.js";
import { taskQueue } from "../src/service/queries.js";
import { verifyBook } from "../src/operations/verify.js";
import { provenance } from "../src/release/export.js";
import { serve } from "../src/http/server.js";
import { scenario } from "./setup.js";

const { desk, northField: runner1, reviewer, publisher } = actors;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = origin;
const CASE = "daycase";
const HM = "house";

const eveRunner: Actor = { id: "runner-eve", role: "enumerator", districts: [north] };
const dupRunner: Actor = { id: "runner-dup", role: "enumerator", districts: [north] };
const offRunner: Actor = { id: "runner-off", role: "enumerator", districts: [north] };
const cancelRunner: Actor = { id: "runner-cancel", role: "enumerator", districts: [north] };

const daySlot = { id: "day", label: "白天", start: T0 + 3 * HOUR, end: T0 + 7 * HOUR };
const eveSlot = { id: "evening", label: "傍晚", start: T0 + 19 * HOUR, end: T0 + 22 * HOUR };
const slots = [daySlot, eveSlot];
const shiftDay = { id: "shift-day", district: north, worker: runner1.id, start: T0 + 2.5 * HOUR, end: T0 + 7.5 * HOUR, capacity: 8 };
const shiftEve = { id: "shift-eve", district: north, worker: eveRunner.id, start: T0 + 18.5 * HOUR, end: T0 + 22.5 * HOUR, capacity: 8 };

interface World {
  s: ReturnType<typeof scenario>;
  caseId: string;
}

function openWorld(t: { after: (fn: () => void) => void }, caseId = CASE, targetId = HM): World {
  const s = scenario();
  t.after(() => s.db.close());
  s.clock(T0 - HOUR);
  s.act("campaign.open", desk, {
    campaign: caseId, id: caseId, label: "早晚访问衔接案例",
    opens: T0, closes: T0 + DAY, districts: [{ id: north, label: "北区示例" }],
  });
  s.act("frame.import", desk, {
    campaign: caseId, id: "imp-" + caseId, label: "案例名录", fromHash: digest("rows-" + caseId),
    district: north, rows: [{ id: targetId, district: north, kind: "household", sector: "crop", locator: "傍晚回访路点" }],
  });
  s.act("frame.seal", desk, { campaign: caseId });
  s.act("form.publish", desk, { campaign: caseId, id: "form-" + caseId, effectiveAt: T0, byKind });
  s.act("visit.plan", desk, { campaign: caseId, id: "plan-" + caseId, district: north, slots });
  s.act("shift.create", desk, { campaign: caseId, ...shiftDay });
  s.act("shift.create", desk, { campaign: caseId, ...shiftEve });
  return { s, caseId };
}

function appoint(
  w: World,
  a: { id: string; target?: string; slot: string; shift?: string; assignment?: string; plan?: string },
): Appointment {
  return w.s.act<Appointment>("appointment.create", desk, {
    campaign: w.caseId, plan: "plan-" + w.caseId, target: HM, ...a,
  }).value;
}

function issuePacket(w: World, actor: Actor, id: string, shift: string, targets: string[], forTime: number): Packet {
  return w.s.act<{ packet: Packet }>("packet.issue", actor, {
    campaign: w.caseId, id, shift, targets, forTime,
  }).value.packet;
}

function upload(w: World, actor: Actor, id: string, p: Packet, rows: object[]) {
  return w.s.act("return.ingest", actor, {
    campaign: w.caseId, id, packet: p.id, packetHash: p.digest, rows,
  });
}

function accept(w: World, id: string, entry: string, extras: Record<string, unknown> = {}) {
  const hash = w.s.db.read().state.records.entries[entry]!.hash;
  return w.s.act("review.decide", reviewer, {
    campaign: w.caseId, id, submission: entry, hash, result: "accept", reason: "核对真实访问", ...extras,
  });
}

function closeWorld(w: World, closeId = "close-" + w.caseId) {
  w.s.clock(T0 + DAY);
  return w.s.act("district.close", desk, { campaign: w.caseId, id: closeId, district: north });
}

function detail(w: World, actor: Actor = reviewer, target = HM) {
  return visitDetailView(w.s.db, actor, w.caseId, north, target);
}

test("白天未遇见确认留档后，傍晚跨班次复访采到答卷即可结案并串联全部真实访问", t => {
  const w = openWorld(t);
  // 第一轮：白天预约 + 白班派工
  appoint(w, { id: "ap-day", slot: "day", shift: shiftDay.id, assignment: "task-day" });
  w.s.clock(T0 + 3 * HOUR);
  const dayPacket = issuePacket(w, runner1, "pkt-day", shiftDay.id, [HM], T0 + 3 * HOUR);
  w.s.clock(T0 + 5 * HOUR);
  upload(w, runner1, "drop-day", dayPacket, [
    exceptional("ret-day", HM, T0 + 4 * HOUR, "absent", "白天全家在地里，未遇见"),
  ]);
  accept(w, "dec-day", "ret-day");

  let board = visitBoardView(w.s.db, desk, w.caseId, north);
  assert.equal(board.plan?.slots.map(x => x.id).join(","), "day,evening");
  assert.equal(board.items[0]?.confirmed, 1);
  assert.equal(board.items[0]?.slots.find(x => x.id === "day")?.state, "confirmed");
  assert.equal(board.items[0]?.slots.find(x => x.id === "evening")?.state, "missing");
  // 下一位登记员（傍晚班次、另一个人）能看到白天确实上过门以及还缺傍晚时段
  const eveQueue = taskQueue(w.s.db, eveRunner, w.caseId);
  const eveTask = eveQueue.shifts.find(x => x.id === shiftEve.id)?.tasks[0];
  assert.equal(eveTask, undefined); // 傍晚派工尚未建立时队列里没有任务
  const dayDetail = detail(w, eveRunner);
  assert.equal(dayDetail.slots.find(x => x.id === "day")?.canonical?.submission, "ret-day");
  assert.equal(dayDetail.slots.find(x => x.id === "evening")?.state, "missing");
  assert.equal(dayDetail.appointments.find(a => a.id === "ap-day")?.status, "visited");

  // 下一轮傍晚：协调员为傍晚时段另开派工（不同班次、不同登记员）
  appoint(w, { id: "ap-eve", slot: "evening", shift: shiftEve.id, assignment: "task-eve" });
  const eveQueue2 = taskQueue(w.s.db, eveRunner, w.caseId);
  const eveTask2 = eveQueue2.shifts.find(x => x.id === shiftEve.id)?.tasks.find(x => x.target === HM);
  assert.equal(eveTask2?.slot, "evening");
  assert.equal(eveTask2?.slots.find(x => x.id === "day")?.state, "confirmed");
  assert.equal(eveTask2?.slots.find(x => x.id === "evening")?.state, "missing");
  w.s.clock(T0 + 19 * HOUR);
  const evePacket = issuePacket(w, eveRunner, "pkt-eve", shiftEve.id, [HM], T0 + 19 * HOUR);
  w.s.clock(T0 + 20 * HOUR);
  upload(w, eveRunner, "drop-eve", evePacket, [
    collected("ret-eve", HM, T0 + 20 * HOUR, { areaSqm: 520, headCount: 0 }),
  ]);
  accept(w, "dec-eve", "ret-eve");

  const after = detail(w, eveRunner);
  assert.equal(after.basis?.kind, "questionnaire");
  assert.equal(after.basis?.submission, "ret-eve");
  assert.deepEqual(after.basis?.visits.map(v => [v.slot, v.submission]),
    [["day", "ret-day"], ["evening", "ret-eve"]]);
  const board2 = visitBoardView(w.s.db, reviewer, w.caseId, north);
  assert.equal(board2.items[0]?.covered, true);
  assert.equal(board2.items[0]?.basis, "questionnaire");
  // 班表显示两个工位都已占用、空余为容量减一
  const schedule = scheduleBoardView(w.s.db, desk, w.caseId, north);
  const dayRow = schedule.rows.find(r => r.id === shiftDay.id)!;
  const eveRow = schedule.rows.find(r => r.id === shiftEve.id)!;
  assert.equal(dayRow.used, 1);
  assert.equal(dayRow.free, shiftDay.capacity - 1);
  assert.equal(eveRow.used, 1);
  assert.equal(schedule.reassignable.length, 0);

  closeWorld(w);
  const state = w.s.db.read().state;
  const closure = state.publications.closures["close-" + CASE]!;
  assert.equal(closure.coverage.length, 1);
  const covered = closure.coverage[0]!;
  assert.equal(covered.outcome, "collected");
  assert.equal(covered.submission, "ret-eve");
  assert.equal(covered.basis?.kind, "questionnaire");
  assert.deepEqual(covered.basis?.visits.map(v => v.submission), ["ret-day", "ret-eve"]);
  assert.equal(closure.totals.count, 1);
  assert.equal(closure.totals.collected, 1);
  assert.equal(closure.totals.sums.areaSqm, 520);
  assert.deepEqual(verifyBook(state), []);

  // 封存/发布人员可经出处链分辨：这是用傍晚有效答卷结案、且附白天真实未遇见访问
  w.s.act("release.publish", publisher, { campaign: w.caseId, id: "rel-" + CASE, label: "早晚衔接发布" });
  const publishedState = w.s.db.read().state;
  const campaign = publishedState.directory.campaigns[CASE]!;
  const provenanceView = provenance(publishedState.publications, campaign, "rel-" + CASE, north, publisher);
  assert.equal(provenanceView.coverage[0]?.basis?.kind, "questionnaire");
  assert.equal(provenanceView.coverage[0]?.basis?.visits.length, 2);
  const sealed = closureDetailView(w.s.db, publisher, w.caseId, north);
  assert.equal(sealed.closure.id, closure.id);
  assert.equal(sealed.closure.coverage[0]?.basis?.visits.length, 2);
});

test("始终没遇见时封存只列去重后的真实时段访问，重复上传、脱段回执和撤销派工均不充数", t => {
  const w = openWorld(t, "nevercase", "hm2");
  // 每个时段都有正式预约/派工
  appoint(w, { id: "ap-day", target: "hm2", slot: "day", shift: shiftDay.id, assignment: "t-day" });
  appoint(w, { id: "ap-eve", target: "hm2", slot: "evening", shift: shiftEve.id, assignment: "t-eve" });
  // 白天各份工作包在白班开始时领取（领取时刻早于采集时刻）
  const dayPacket = issuePacket(w, runner1, "pkt-day", shiftDay.id, ["hm2"], T0 + 3 * HOUR);
  // 同一白天时段的第二份派工与重复上传（另一位登记员、另一个白班）
  const shiftDayDup = { id: "shift-day-dup", district: north, worker: dupRunner.id, start: T0 + 3 * HOUR, end: T0 + 7 * HOUR, capacity: 4 };
  w.s.act("shift.create", desk, { campaign: w.caseId, ...shiftDayDup });
  appoint(w, { id: "ap-day-dup", target: "hm2", slot: "day", shift: shiftDayDup.id, assignment: "t-day-dup" });
  const dupPacket = issuePacket(w, dupRunner, "pkt-day-dup", shiftDayDup.id, ["hm2"], T0 + 3 * HOUR);
  // 没按约时段上门：预约在白天，采集时刻却在中午（不属于任何要求时段窗口）
  const shiftOff = { id: "shift-off", district: north, worker: offRunner.id, start: T0 + 11 * HOUR, end: T0 + 13 * HOUR, capacity: 2 };
  w.s.act("shift.create", desk, { campaign: w.caseId, ...shiftOff });
  appoint(w, { id: "ap-off", target: "hm2", slot: "day", shift: shiftOff.id, assignment: "t-off" });
  const offPacket = issuePacket(w, offRunner, "pkt-off", shiftOff.id, ["hm2"], T0 + 11 * HOUR);
  // 一个被取消的白天预约：取消即撤回其派工，班表工位释放
  const shiftCancel = { id: "shift-cancel", district: north, worker: cancelRunner.id, start: T0 + 3 * HOUR, end: T0 + 7 * HOUR, capacity: 3 };
  w.s.act("shift.create", desk, { campaign: w.caseId, ...shiftCancel });
  appoint(w, { id: "ap-cancel", target: "hm2", slot: "day", shift: shiftCancel.id, assignment: "t-cancel" });
  w.s.act("appointment.cancel", desk, { campaign: w.caseId, id: "ap-cancel", reason: "户主要求改期" });

  // 白天第一次真实未遇见
  w.s.clock(T0 + 5 * HOUR);
  upload(w, runner1, "drop-day", dayPacket, [
    exceptional("ret-day", "hm2", T0 + 4 * HOUR, "absent", "白天未遇"),
  ]);
  accept(w, "dec-day", "ret-day");
  // 同一时段的重复到访上传（不同派工/登记员），审核同样确认为真实回执
  w.s.clock(T0 + 6 * HOUR);
  upload(w, dupRunner, "drop-day-dup", dupPacket, [
    exceptional("ret-day-dup", "hm2", T0 + 4 * HOUR + 30 * 60_000, "absent", "重复上门仍未遇"),
  ]);
  accept(w, "dec-day-dup", "ret-day-dup");
  // 脱段回执：真实存在并审核，但不归入任何要求时段
  w.s.clock(T0 + 12 * HOUR);
  upload(w, offRunner, "drop-off", offPacket, [
    exceptional("ret-off", "hm2", T0 + 12 * HOUR, "absent", "中午顺路去过，家里没人"),
  ]);
  accept(w, "dec-off", "ret-off");
  // 傍晚真实未遇见
  w.s.clock(T0 + 19 * HOUR);
  const evePacket = issuePacket(w, eveRunner, "pkt-eve", shiftEve.id, ["hm2"], T0 + 19 * HOUR);
  w.s.clock(T0 + 20 * HOUR);
  upload(w, eveRunner, "drop-eve", evePacket, [
    exceptional("ret-eve", "hm2", T0 + 20 * HOUR, "absent", "傍晚仍未遇见"),
  ]);
  accept(w, "dec-eve", "ret-eve");

  const d = detail(w, reviewer, "hm2");
  const dayRow = d.slots.find(x => x.id === "day")!;
  const eveRow = d.slots.find(x => x.id === "evening")!;
  assert.equal(dayRow.state, "confirmed");
  assert.equal(dayRow.canonical?.submission, "ret-day"); // 最早确认的一条为该时段代表
  assert.deepEqual(dayRow.canonical?.duplicates, ["ret-day-dup"]);
  assert.equal(dayRow.duplicateCount, 1);
  assert.equal(eveRow.canonical?.submission, "ret-eve");
  assert.deepEqual(d.offSlot.map(x => x.submission), ["ret-off"]);
  assert.equal(d.basis?.kind, "slot-visits");
  assert.deepEqual(d.basis?.visits.map(v => [v.slot, v.submission]), [["day", "ret-day"], ["evening", "ret-eve"]]);

  const board = visitBoardView(w.s.db, desk, w.caseId, north);
  assert.equal(board.items[0]?.confirmed, 2);
  assert.equal(board.items[0]?.required, 2);
  assert.equal(board.items[0]?.basis, "slot-visits");
  const schedule = scheduleBoardView(w.s.db, desk, w.caseId, north);
  const cancelRow = schedule.rows.find(r => r.id === "shift-cancel")!;
  assert.equal(cancelRow.used, 0);
  assert.equal(cancelRow.free, shiftCancel.capacity);
  assert.equal(schedule.reassignable.length, 0); // 两个时段都已有确认访问

  closeWorld(w, "close-never");
  const state = w.s.db.read().state;
  const closure = state.publications.closures["close-never"]!;
  const covered = closure.coverage[0]!;
  assert.equal(covered.basis?.kind, "slot-visits");
  assert.deepEqual(covered.basis?.visits.map(v => v.submission), ["ret-day", "ret-eve"]);
  assert.equal(covered.outcome, "absent"); // 对象级结论为始终未遇见，只计一个对象
  assert.equal(closure.totals.count, 1);
  assert.equal(closure.totals.absent, 1);
  // 预约本身不是访问：记录里有 5 张预约，支撑结案的只有 2 条去重真实访问
  assert.equal(Object.keys(state.visits.appointments).length, 5);
  assert.equal(covered.basis!.visits.length, 2);
  assert.deepEqual(verifyBook(state), []);
});

test("只有预约没有真实访问时不能封存，错误列明待完成时段", t => {
  const w = openWorld(t, "apptonly", "hm3");
  appoint(w, { id: "ap-day", target: "hm3", slot: "day", shift: shiftDay.id, assignment: "t-day" });
  appoint(w, { id: "ap-eve", target: "hm3", slot: "evening", shift: shiftEve.id, assignment: "t-eve" });
  const board = visitBoardView(w.s.db, desk, w.caseId, north);
  assert.equal(board.items[0]?.covered, false);
  assert.equal(board.items[0]?.confirmed, 0);
  w.s.clock(T0 + DAY);
  assert.throws(() => w.s.act("district.close", desk, { campaign: w.caseId, id: "close-no", district: north }),
    (error: unknown) => {
      assert.equal((error as { code: string }).code, "COVERAGE_OPEN");
      assert.match((error as Error).message, /hm3/);
      assert.match((error as Error).message, /day/);
      assert.match((error as Error).message, /evening/);
      return true;
    });
  assert.deepEqual(verifyBook(w.s.db.read().state), []);
});

test("后约先回：傍晚答卷先确认结案并释放白班预约，白班晚到回执不得倒回已确认结论", t => {
  const w = openWorld(t, "ordercase", "hm4");
  appoint(w, { id: "ap-day", target: "hm4", slot: "day", shift: shiftDay.id, assignment: "task-day" });
  appoint(w, { id: "ap-eve", target: "hm4", slot: "evening", shift: shiftEve.id, assignment: "task-eve" });
  w.s.clock(T0 + 3 * HOUR);
  const dayPacket = issuePacket(w, runner1, "pkt-day", shiftDay.id, ["hm4"], T0 + 3 * HOUR);
  w.s.clock(T0 + 19 * HOUR);
  const evePacket = issuePacket(w, eveRunner, "pkt-eve", shiftEve.id, ["hm4"], T0 + 19 * HOUR);
  // 傍晚（后约）先采到有效答卷并先审核
  w.s.clock(T0 + 20 * HOUR);
  upload(w, eveRunner, "drop-eve-first", evePacket, [
    collected("ret-eve-first", "hm4", T0 + 20 * HOUR, { areaSqm: 880 }),
  ]);
  accept(w, "dec-eve-first", "ret-eve-first");
  let d = detail(w, reviewer, "hm4");
  assert.equal(d.basis?.submission, "ret-eve-first");
  assert.equal(d.appointments.find(a => a.id === "ap-day")?.status, "released");
  assert.equal(d.appointments.find(a => a.id === "ap-eve")?.status, "visited");

  // 白班（前约）的回执晚到：按实际采集时刻与当时班次安排仍可入库、审核
  w.s.clock(T0 + 21 * HOUR);
  upload(w, runner1, "drop-day-late", dayPacket, [
    exceptional("ret-day-late", "hm4", T0 + 5 * HOUR, "absent", "白班回执晚到"),
  ]);
  accept(w, "dec-day-late", "ret-day-late");
  d = detail(w, reviewer, "hm4");
  // 已确认的傍晚答卷结论不被前约晚到回执倒回
  assert.equal(d.basis?.kind, "questionnaire");
  assert.equal(d.basis?.submission, "ret-eve-first");
  assert.deepEqual(d.basis?.visits.map(v => v.submission), ["ret-day-late", "ret-eve-first"]);

  closeWorld(w, "close-order");
  const state = w.s.db.read().state;
  const covered = state.publications.closures["close-order"]!.coverage[0]!;
  assert.equal(covered.submission, "ret-eve-first");
  assert.equal(covered.outcome, "collected");
  assert.equal(covered.answers.areaSqm, 880);
  assert.deepEqual(verifyBook(state), []);
});

test("改约保留旧链并另开新班派工，跨班次登记员经看板看到剩余时段，同义命令可用", t => {
  const w = openWorld(t, "reschedcase", "hm5");
  appoint(w, { id: "ap-old", target: "hm5", slot: "day", shift: shiftDay.id, assignment: "task-old" });
  // 协调员把白天预约改到傍晚班次
  w.s.clock(T0 + 8 * HOUR);
  const next = w.s.act<Appointment>("appointment.reschedule", desk, {
    campaign: w.caseId, id: "ap-old", newId: "ap-new", slot: "evening", shift: shiftEve.id,
    reason: "户主白天要下地，改到傍晚",
  }).value;
  assert.equal(next.supersedes, "ap-old");
  assert.equal(next.status, "active");
  const state = w.s.db.read().state;
  assert.equal(state.visits.appointments["ap-old"]?.status, "rescheduled");
  assert.equal(state.roster.assignments["task-old"]?.withdrawn?.reason.includes("改约"), true);
  assert.equal(state.roster.assignments[next.assignment!]?.shift, shiftEve.id);
  // 旧白班工位释放，傍晚工位新增
  const schedule = scheduleBoardView(w.s.db, desk, w.caseId, north);
  assert.equal(schedule.rows.find(r => r.id === shiftDay.id)?.used, 0);
  assert.equal(schedule.rows.find(r => r.id === shiftEve.id)?.used, 1);
  // 傍晚登记员领包、上传、审核结案
  w.s.clock(T0 + 19 * HOUR);
  const packet = issuePacket(w, eveRunner, "pkt-new", shiftEve.id, ["hm5"], T0 + 19 * HOUR);
  w.s.clock(T0 + 20 * HOUR);
  upload(w, eveRunner, "drop-new", packet, [
    collected("ret-new", "hm5", T0 + 20 * HOUR, { areaSqm: 300, headCount: 2 }),
  ]);
  accept(w, "dec-new", "ret-new");
  closeWorld(w, "close-resched");
  assert.deepEqual(verifyBook(w.s.db.read().state), []);

  // 同义命令名与容错字段也能办理
  const aliasWorld = openWorld(t, "aliascase", "hm6");
  const plan = aliasWorld.s.act<{ id: string; slots: { id: string; label: string }[] }>("visit.schedule", desk, {
    campaign: "aliascase", id: "plan-alias-v2", district: north,
    windows: [{ code: "am", name: "上午", from: T0 + 1 * HOUR, to: T0 + 3 * HOUR }],
  }).value;
  assert.equal(plan.id, "plan-alias-v2");
  assert.equal(plan.slots[0]?.id, "am");
  assert.equal(plan.slots[0]?.label, "上午");
  const aliasAppt = aliasWorld.s.act<Appointment>("appointment.schedule", desk, {
    campaign: "aliascase", id: "ap-alias", plan: "plan-aliascase", target: "hm6", slot: "day",
    shift: shiftDay.id, assignment: "task-alias",
  }).value;
  assert.equal(aliasAppt.id, "ap-alias");
  assert.equal(aliasAppt.assignment, "task-alias");
  assert.deepEqual(verifyBook(aliasWorld.s.db.read().state), []);
});

test("新查询路由在真实 HTTP 服务上对不同角色开放并返回时段看板", async t => {
  const w = openWorld(t, "httpcase", "hm7");
  appoint(w, { id: "ap-day", target: "hm7", slot: "day", shift: shiftDay.id, assignment: "task-day" });
  const server = serve(w.s.db);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const headers = (actor: Actor) => ({
    "x-census-user": actor.id, "x-census-role": actor.role,
    "x-census-districts": actor.districts.join(","),
  });
  const board = await fetch(root + "/campaigns/httpcase/visit-board/north", { headers: headers(reviewer) });
  assert.equal(board.status, 200);
  const boardJson = await board.json() as { items: { id: string; required: number }[]; plan: { slots: unknown[] } };
  assert.equal(boardJson.items[0]?.id, "hm7");
  assert.equal(boardJson.items[0]?.required, 2);
  assert.equal(boardJson.plan?.slots.length, 2);
  const detailResp = await fetch(root + "/campaigns/httpcase/visit/north/hm7", { headers: headers(eveRunner) });
  assert.equal(detailResp.status, 200);
  const detailJson = await detailResp.json() as { slots: { id: string; state: string }[] };
  assert.equal(detailJson.slots.map(x => x.id).join(","), "day,evening");
  const scheduleResp = await fetch(root + "/campaigns/httpcase/schedule/north", { headers: headers(desk) });
  assert.equal(scheduleResp.status, 200);
  const scheduleJson = await scheduleResp.json() as { rows: { id: string; free: number }[] };
  assert.ok(scheduleJson.rows.some(r => r.id === shiftDay.id && r.free === shiftDay.capacity - 1));
  // 跨区人员被拒
  const denied = await fetch(root + "/campaigns/httpcase/visit-board/south", { headers: headers(eveRunner) });
  assert.equal(denied.status, 403);
  // 新写命令同样走真实 /commands 通道（含身份头与 201 回执）
  const posted = await fetch(root + "/commands", {
    method: "POST",
    headers: { ...headers(desk), "content-type": "application/json" },
    body: JSON.stringify({
      key: "http-plan-1", command: "visit.plan",
      data: { campaign: "httpcase", id: "plan-http-v2", district: north, slots: [daySlot] },
    }),
  });
  assert.equal(posted.status, 201);
  const postedJson = await posted.json() as { value: { id: string } };
  assert.equal(postedJson.value.id, "plan-http-v2");
});

test("只有时段计划加普通跨班次派工时，回执按采集时刻归入时段，全未遇见也能凭真实访问封存", t => {
  const w = openWorld(t, "legacyplan", "hm8");
  // 不建预约实体，直接用既有 assignment.create 在两个时段班次各派一单
  w.s.act("assignment.create", desk, { campaign: w.caseId, id: "a-day", shift: shiftDay.id, target: "hm8" });
  w.s.act("assignment.create", desk, { campaign: w.caseId, id: "a-eve", shift: shiftEve.id, target: "hm8" });
  w.s.clock(T0 + 3 * HOUR);
  const dayPacket = issuePacket(w, runner1, "pkt-ld", shiftDay.id, ["hm8"], T0 + 3 * HOUR);
  w.s.clock(T0 + 5 * HOUR);
  upload(w, runner1, "drop-ld", dayPacket, [
    exceptional("ret-ld", "hm8", T0 + 4 * HOUR, "absent", "白天未遇"),
  ]);
  accept(w, "dec-ld", "ret-ld");
  w.s.clock(T0 + 19 * HOUR);
  const evePacket = issuePacket(w, eveRunner, "pkt-le", shiftEve.id, ["hm8"], T0 + 19 * HOUR);
  w.s.clock(T0 + 20 * HOUR);
  upload(w, eveRunner, "drop-le", evePacket, [
    exceptional("ret-le", "hm8", T0 + 20 * HOUR, "absent", "傍晚未遇"),
  ]);
  accept(w, "dec-le", "ret-le");
  const d = detail(w, reviewer, "hm8");
  assert.equal(d.appointments.length, 0);
  assert.equal(d.slots.find(x => x.id === "day")?.canonical?.submission, "ret-ld");
  assert.equal(d.slots.find(x => x.id === "evening")?.canonical?.submission, "ret-le");
  assert.equal(d.basis?.kind, "slot-visits");
  closeWorld(w, "close-legacy");
  const state = w.s.db.read().state;
  assert.deepEqual(state.publications.closures["close-legacy"]!.coverage[0]!.basis!.visits
    .map(v => v.submission), ["ret-ld", "ret-le"]);
  assert.deepEqual(verifyBook(state), []);
});
