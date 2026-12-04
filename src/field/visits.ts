import { code, digest, inDistrict, list, need, object, permission, present, string, time } from "../core/values.js";
import type { Actor, Mark } from "../core/values.js";
import { targetAt } from "../frame/directory.js";
import type { Campaign, Target } from "../frame/directory.js";
import { assign, shiftAt, withdraw } from "./roster.js";
import type { Assignment, Roster } from "./roster.js";
import { targetReturns } from "./returns.js";
import type { FieldReturn, Outcome, Returns } from "./returns.js";
import type { Decision, Review } from "../review/decisions.js";

/**
 * 访问机会（时段计划）与预约。
 *
 * 协调员在调查期为每个区设定若干可区别的访问时段（如白天、傍晚），
 * 每个对象在每个时段至多需要一次“按约上门且被审核确认”的真实访问。
 * 预约挂到班次/派工上，回执经工作包回到派工；覆盖结论由本模块的
 * 时段看板与覆盖依据统一计算，预约本身、同时段重复上传、未按约时段
 * 的回执以及事后撤销派工的回执都不会增加有效访问次数。
 */
export interface VisitSlot {
  id: string;
  label: string;
  /** 毫秒时间戳，左闭右开 */
  start: number;
  end: number;
}
export interface VisitPlan {
  id: string;
  campaign: string;
  district: string;
  slots: VisitSlot[];
  stamp: Mark;
  hash: string;
}
export type AppointmentStatus =
  | "active"      // 已预约，尚未产生确认访问
  | "visited"     // 该预约的回执已被审核接受
  | "rescheduled" // 已改约，由 supersedes 链指向新预约
  | "cancelled"   // 已取消
  | "released";    // 对象已由有效答卷结案，其余未办预约被释放
export interface Appointment {
  id: string;
  campaign: string;
  district: string;
  target: string;
  plan: string;
  slot: string;
  shift?: string;
  assignment?: string;
  status: AppointmentStatus;
  reason?: string;
  created: Mark;
  closed?: Mark;
  supersedes?: string;
  visit?: string;
}
export interface Visits {
  plans: Record<string, VisitPlan>;
  appointments: Record<string, Appointment>;
  /** 每个区当前生效的访问计划编号 */
  current: Record<string, string>;
}

export function emptyVisits(): Visits {
  return { plans: {}, appointments: {}, current: {} };
}

/** 容忍不同调用方的字段命名（契约扩展期的兼容读取）。 */
function pick(row: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) {
      return row[key];
    }
  }
  return undefined;
}

export function districtOf(data: Record<string, unknown>): string {
  return code(pick(data, ["district", "districtId", "area"]), "调查区");
}

function slotTime(row: Record<string, unknown>, keys: readonly string[]): unknown {
  const direct = pick(row, keys);
  if (direct !== undefined) {
    return direct;
  }
  for (const containerKey of ["window", "range", "timeWindow", "interval"]) {
    const container = row[containerKey];
    if (container && typeof container === "object" && !Array.isArray(container)) {
      const nested = pick(container as Record<string, unknown>, keys);
      if (nested !== undefined) {
        return nested;
      }
    }
  }
  return undefined;
}

function parseSlot(raw: unknown): VisitSlot {
  const row = object(raw, "访问时段");
  const id = code(pick(row, ["id", "code", "key", "slot", "slotId", "periodId"]), "时段编号");
  const label = string(pick(row, ["label", "name", "title", "text", "slotLabel"]), "时段名称", 40);
  const start = time(slotTime(row, ["start", "startAt", "startTime", "from", "begin", "beginAt"]), "时段开始");
  const end = time(slotTime(row, ["end", "endAt", "endTime", "to", "finish"]), "时段结束");
  need(start < end, "SLOT_WINDOW", "时段开始须早于结束", 400);
  return { id, label, start, end };
}

export function createPlan(
  visits: Visits, campaign: Campaign, raw: unknown, actor: Actor, stamp: Mark,
): VisitPlan {
  permission(actor, "coordinator");
  const data = object(raw, "访问机会设置");
  const id = code(pick(data, ["id", "plan", "planId", "code"]), "访问计划编号");
  need(!visits.plans[id], "PLAN_EXISTS", "访问计划编号已使用");
  const district = districtOf(data);
  present(campaign.districts[district], "调查区");
  inDistrict(actor, district);
  const slots = list(
    pick(data, ["slots", "windows", "periods", "opportunities", "visitSlots"]),
    "访问时段", parseSlot, 1, 12,
  );
  uniqueIds(slots.map(item => item.id), "时段编号");
  const ordered = [...slots].sort((a, b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id));
  for (const slot of ordered) {
    need(slot.start >= campaign.opens && slot.end <= campaign.closes,
      "SLOT_WINDOW", "时段须落在登记时间内：" + slot.label, 400);
  }
  for (let i = 1; i < ordered.length; i += 1) {
    const previous = ordered[i - 1]!;
    const current = ordered[i]!;
    need(previous.end <= current.start, "SLOT_OVERLAP",
      "时段时间重叠，无法作为可区别时段：" + current.label, 400);
  }
  const terms = { id, campaign: campaign.id, district, slots: ordered };
  const plan: VisitPlan = { ...terms, stamp, hash: digest(terms) };
  visits.plans[id] = plan;
  visits.current[district] = id;
  return plan;
}

function uniqueIds(items: readonly string[], label: string): void {
  need(new Set(items).size === items.length, "DUPLICATE", label + "有重复项", 400);
}

export function currentPlan(visits: Visits, district: string): VisitPlan | undefined {
  const pointed = visits.current[district];
  if (pointed && visits.plans[pointed]) {
    return visits.plans[pointed];
  }
  return Object.values(visits.plans)
    .filter(plan => plan.district === district)
    .sort((a, b) => b.stamp.when - a.stamp.when || b.id.localeCompare(a.id))[0];
}

export function planAt(visits: Visits, id: unknown): VisitPlan {
  return present(visits.plans[code(id, "访问计划编号")], "访问计划");
}

export function slotAt(plan: VisitPlan, slotId: string): VisitSlot {
  return present(plan.slots.find(slot => slot.id === slotId), "访问时段：" + slotId);
}

interface AppointmentShape {
  id: string;
  target: Target;
  plan: VisitPlan;
  slot: VisitSlot;
  shiftId?: string;
  assignmentId?: string;
  reason?: string;
}

function readAppointmentShape(
  visits: Visits, campaign: Campaign, data: Record<string, unknown>,
): AppointmentShape {
  const target = targetAt(campaign, pick(data, ["target", "targetId", "object", "targetCode"]));
  const planIdRaw = pick(data, ["plan", "planId", "visitPlan", "visitPlanId", "planCode"]);
  const plan = planIdRaw === undefined
    ? present(currentPlan(visits, target.district), "该区尚未设定访问时段")
    : planAt(visits, planIdRaw);
  need(plan.campaign === campaign.id && plan.district === target.district,
    "PLAN_SCOPE", "访问计划不属于预约对象所在区域");
  const slotId = code(pick(data, ["slot", "slotId", "period", "timeSlot", "visitSlot", "slotCode"]), "时段");
  const slot = slotAt(plan, slotId);
  const reasonRaw = data.reason;
  const reason = reasonRaw === undefined ? undefined : string(reasonRaw, "预约说明", 300);
  const shiftRaw = pick(data, ["shift", "shiftId"]);
  const assignmentRaw = pick(data, ["assignment", "assignmentId", "task", "dispatch"]);
  return {
    id: code(pick(data, ["id", "appointment", "appointmentId"]), "预约编号"),
    target, plan, slot, reason,
    shiftId: shiftRaw === undefined ? undefined : code(shiftRaw, "班次编号"),
    assignmentId: assignmentRaw === undefined ? undefined : code(assignmentRaw, "派工编号"),
  };
}

/** 把派工挂到预约时段上，并双向回填引用。 */
export function attachAppointment(
  visits: Visits, roster: Roster, task: Assignment, appointmentId: unknown,
): Appointment {
  const appointment = present(visits.appointments[code(appointmentId, "预约编号")], "预约");
  need(appointment.campaign === task.campaign && appointment.district === task.district &&
    appointment.target === task.target, "APPOINTMENT_SCOPE", "预约与派工不属于同一对象或区域");
  need(appointment.status === "active", "APPOINTMENT_STATE", "预约已改约、取消或释放");
  const plan = planAt(visits, appointment.plan);
  need(plan.slots.some(slot => slot.id === appointment.slot), "SLOT_MISSING", "预约时段已不存在");
  task.appointment = appointment.id;
  task.plan = appointment.plan;
  task.slot = appointment.slot;
  appointment.assignment = task.id;
  appointment.shift = task.shift;
  return appointment;
}

function linkOrCreateTask(
  visits: Visits, roster: Roster, campaign: Campaign, shape: AppointmentShape,
  actor: Actor, stamp: Mark,
): Assignment | undefined {
  const { assignmentId, shiftId, target } = shape;
  if (assignmentId !== undefined) {
    const existing = roster.assignments[assignmentId];
    if (existing) {
      need(existing.campaign === campaign.id && existing.target === target.id,
        "APPOINTMENT_SCOPE", "派工与预约对象不一致");
      need(!existing.withdrawn, "ASSIGN_CLOSED", "派工已撤回");
      if (shiftId !== undefined) {
        need(existing.shift === shiftId, "APPOINTMENT_SCOPE", "派工不属于所选班次");
      }
      existing.plan = shape.plan.id;
      existing.slot = shape.slot.id;
      return existing;
    }
    need(shiftId !== undefined, "APPOINTMENT_NEED_SHIFT", "登记新派工须同时提供班次");
    const task = assign(roster, campaign, { id: assignmentId, target: target.id, shift: shiftId }, actor, stamp);
    task.plan = shape.plan.id;
    task.slot = shape.slot.id;
    return task;
  }
  if (shiftId !== undefined) {
    shiftAt(roster, shiftId, campaign);
    const autoId = shape.id + "-task";
    need(!roster.assignments[autoId], "ASSIGN_EXISTS", "预约对应派工编号已使用");
    const task = assign(roster, campaign, { id: autoId, target: target.id, shift: shiftId }, actor, stamp);
    task.plan = shape.plan.id;
    task.slot = shape.slot.id;
    return task;
  }
  return undefined;
}

export function createAppointment(
  visits: Visits, roster: Roster, campaign: Campaign, raw: unknown, actor: Actor, stamp: Mark,
): Appointment {
  permission(actor, "coordinator");
  const data = object(raw, "预约");
  const shape = readAppointmentShape(visits, campaign, data);
  need(!visits.appointments[shape.id], "APPOINTMENT_EXISTS", "预约编号已使用");
  const task = linkOrCreateTask(visits, roster, campaign, shape, actor, stamp);
  const appointment: Appointment = {
    id: shape.id, campaign: campaign.id, district: shape.target.district,
    target: shape.target.id, plan: shape.plan.id, slot: shape.slot.id,
    shift: task?.shift ?? shape.shiftId, assignment: task?.id,
    status: "active", reason: shape.reason, created: stamp,
  };
  visits.appointments[appointment.id] = appointment;
  if (task) {
    task.appointment = appointment.id;
  }
  return appointment;
}

function appointmentAt(visits: Visits, campaign: Campaign, id: unknown): Appointment {
  const appointment = present(visits.appointments[code(id, "预约编号")], "预约");
  need(appointment.campaign === campaign.id, "APPOINTMENT_SCOPE", "预约不属于此批次");
  return appointment;
}

/** 改约：原预约标记 rescheduled 并保留，新预约以 supersedes 接链，通常另开派工。 */
export function rescheduleAppointment(
  visits: Visits, roster: Roster, records: Returns, campaign: Campaign,
  raw: unknown, actor: Actor, stamp: Mark,
): Appointment {
  permission(actor, "coordinator");
  const data = object(raw, "改约");
  const old = appointmentAt(visits, campaign, pick(data, ["id", "appointment", "appointmentId"]));
  inDistrict(actor, old.district);
  need(old.status === "active", "APPOINTMENT_STATE", "仅有效预约可以改约");
  const newId = code(pick(data, ["newId", "new", "rebookId", "nextId"]), "新预约编号");
  need(!visits.appointments[newId], "APPOINTMENT_EXISTS", "新预约编号已使用");
  const reason = string(pick(data, ["reason", "note"]) ?? "改约", "改约原因", 300);

  const planId = data.plan === undefined ? old.plan : code(data.plan, "访问计划编号");
  const plan = planAt(visits, planId);
  need(plan.campaign === campaign.id && plan.district === old.district, "PLAN_SCOPE", "访问计划不属于该区域");
  const slotId = data.slot === undefined ? old.slot : code(data.slot, "时段编号");
  slotAt(plan, slotId);
  const newShiftId = data.shift === undefined ? old.shift : code(data.shift, "班次编号");

  // 原派工若仍开放且没有待审回执，随改约撤回，避免旧时段派工继续产生计数。
  if (old.assignment) {
    const oldTask = roster.assignments[old.assignment];
    if (oldTask && !oldTask.withdrawn && !oldTask.completed) {
      const pending = targetReturns(records, campaign.id, old.target)
        .some(row => row.status === "pending" && row.assignment === oldTask.id);
      need(!pending, "RETURN_PENDING", "应先办理原派工上的待审核回执");
      withdraw(roster, campaign, { assignment: oldTask.id, reason: "预约改约：" + reason }, actor, stamp);
    }
  }
  old.status = "rescheduled";
  old.closed = stamp;
  old.reason = reason;

  // 新预约的派工：显式给出 assignment 则链接；否则在新班次上另开一份派工，
  // 保证预约与派工一一对应、旧链不被回写。
  let task: Assignment | undefined;
  const assignmentRaw = pick(data, ["assignment", "assignmentId", "task", "dispatch"]);
  if (assignmentRaw !== undefined) {
    const assignmentId = code(assignmentRaw, "派工编号");
    const existing = roster.assignments[assignmentId];
    if (existing) {
      need(existing.campaign === campaign.id && existing.target === old.target && !existing.withdrawn,
        "APPOINTMENT_SCOPE", "派工与预约对象不一致或已撤回");
      if (newShiftId !== undefined) {
        need(existing.shift === newShiftId, "APPOINTMENT_SCOPE", "派工不属于所选班次");
      }
      existing.plan = plan.id;
      existing.slot = slotId;
      task = existing;
    } else {
      need(newShiftId !== undefined, "APPOINTMENT_NEED_SHIFT", "登记新派工须同时提供班次");
      task = assign(roster, campaign, { id: assignmentId, target: old.target, shift: newShiftId }, actor, stamp);
      task.plan = plan.id;
      task.slot = slotId;
    }
  } else if (newShiftId !== undefined) {
    shiftAt(roster, newShiftId, campaign);
    const autoId = newId + "-task";
    need(!roster.assignments[autoId], "ASSIGN_EXISTS", "预约对应派工编号已使用");
    task = assign(roster, campaign, { id: autoId, target: old.target, shift: newShiftId }, actor, stamp);
    task.plan = plan.id;
    task.slot = slotId;
  }

  const next: Appointment = {
    id: newId, campaign: campaign.id, district: old.district, target: old.target,
    plan: plan.id, slot: slotId, shift: task?.shift ?? newShiftId, assignment: task?.id,
    status: "active", reason, created: stamp, supersedes: old.id,
  };
  visits.appointments[newId] = next;
  if (task) {
    task.appointment = newId;
  }
  return next;
}

/** 取消预约；其开放派工一并撤回，已有待审回执时须先处理。 */
export function cancelAppointment(
  visits: Visits, roster: Roster, records: Returns, campaign: Campaign,
  raw: unknown, actor: Actor, stamp: Mark,
): Appointment {
  permission(actor, "coordinator");
  const data = object(raw, "取消预约");
  const appointment = appointmentAt(visits, campaign, data.id);
  inDistrict(actor, appointment.district);
  need(appointment.status === "active", "APPOINTMENT_STATE", "仅有效预约可以取消");
  const reason = string(data.reason ?? "取消预约", "取消原因", 300);
  if (appointment.assignment) {
    const task = roster.assignments[appointment.assignment];
    if (task && !task.withdrawn) {
      const pending = targetReturns(records, campaign.id, appointment.target)
        .some(row => row.status === "pending" && row.assignment === task.id);
      need(!pending, "RETURN_PENDING", "应先办理该派工上的待审核回执");
      if (!task.completed) {
        task.withdrawn = { reason: "预约取消：" + reason, mark: stamp };
      }
    }
  }
  appointment.status = "cancelled";
  appointment.closed = stamp;
  appointment.reason = reason;
  return appointment;
}

/** 回执审核接受后，把对应预约确认为已访问。 */
export function confirmAppointmentVisit(visits: Visits, roster: Roster, entry: FieldReturn, stamp: Mark): void {
  const task = roster.assignments[entry.assignment];
  const appointmentId = task?.appointment;
  if (!appointmentId) {
    return;
  }
  const appointment = visits.appointments[appointmentId];
  if (appointment && appointment.status === "active") {
    appointment.status = "visited";
    appointment.visit = entry.id;
    appointment.closed = stamp;
  }
}

/** 有效答卷结案后，释放同一对象其余仍有效的未办预约。 */
export function releaseOtherAppointments(
  visits: Visits, campaign: Campaign, target: string, stamp: Mark, reason: string,
): Appointment[] {
  const released: Appointment[] = [];
  for (const appointment of Object.values(visits.appointments)) {
    if (appointment.campaign === campaign.id && appointment.target === target &&
      appointment.status === "active") {
      appointment.status = "released";
      appointment.closed = stamp;
      appointment.reason = reason;
      released.push(appointment);
    }
  }
  return released;
}

/* ------------------------------------------------------------------ */
/* 只读：时段归属、看板与覆盖依据                                        */
/* ------------------------------------------------------------------ */

function decisionOf(reviews: Review, entry: FieldReturn): Decision | undefined {
  return Object.values(reviews.decisions).find(decision => decision.submission === entry.id);
}

export interface Attribution {
  slotId?: string;
  /** 实际采集时刻是否落在所预约/标记时段的窗口内（按约上门） */
  within: boolean;
  /** 时段来自预约/派工链路（true）还是仅按采集时刻归入（false） */
  linked: boolean;
}

/**
 * 把一条回执归到可区别时段。优先使用派工→预约上固化的时段与该计划窗口；
 * 没有链路标记时，按实际采集时刻落入的当前计划时段归类。
 */
export function attributeReturn(
  visits: Visits, roster: Roster, plan: VisitPlan | undefined, entry: FieldReturn,
): Attribution {
  const task = roster.assignments[entry.assignment];
  const appointment = task?.appointment ? visits.appointments[task.appointment] : undefined;
  const referencedSlot = appointment?.slot ?? task?.slot;
  const planId = appointment?.plan ?? task?.plan ?? plan?.id;
  const governing = (planId !== undefined ? visits.plans[planId] : undefined) ?? plan;
  if (referencedSlot !== undefined && governing) {
    const slot = governing.slots.find(item => item.id === referencedSlot);
    if (slot) {
      return {
        slotId: slot.id,
        within: entry.observed >= slot.start && entry.observed < slot.end,
        linked: true,
      };
    }
  }
  if (governing) {
    const byTime = governing.slots.find(slot => entry.observed >= slot.start && entry.observed < slot.end);
    if (byTime) {
      return { slotId: byTime.id, within: true, linked: false };
    }
  }
  return { within: false, linked: false };
}

/** 一条回执是否能作为某时段的有效真实访问：已接受、审核链匹配、派工未撤销、预约未作废。 */
export function effectiveDecision(
  visits: Visits, roster: Roster, reviews: Review, entry: FieldReturn,
): Decision | undefined {
  if (entry.status !== "accepted") {
    return undefined;
  }
  const decision = decisionOf(reviews, entry);
  if (!decision || decision.result !== "accept" || decision.submissionHash !== entry.hash) {
    return undefined;
  }
  const task = roster.assignments[entry.assignment];
  if (task?.withdrawn) {
    return undefined;
  }
  const appointment = task?.appointment ? visits.appointments[task.appointment] : undefined;
  if (appointment && (appointment.status === "cancelled" || appointment.status === "rescheduled")) {
    return undefined;
  }
  return decision;
}

export interface SlotVisitRecord {
  slot: string;
  label: string;
  start: number;
  end: number;
  entry: FieldReturn;
  decision: Decision;
  duplicateIds: string[];
}
export type SlotState = "confirmed" | "pending" | "returned" | "missing";
export interface SlotBoardRow {
  id: string;
  label: string;
  start: number;
  end: number;
  state: SlotState;
  canonical?: SlotVisitRecord;
  pendingEntry?: FieldReturn;
  returnedEntry?: FieldReturn;
  returnedDecision?: Decision;
  duplicateCount: number;
  appointments: Appointment[];
}
export interface TargetBoard {
  plan?: VisitPlan;
  rows: SlotBoardRow[];
  canonicalVisits: SlotVisitRecord[];
  offSlot: { entry: FieldReturn; slotId?: string }[];
  unattributed: FieldReturn[];
}

function decisionTime(decision: Decision | undefined, entry: FieldReturn): number {
  return decision?.stamp.when ?? entry.received.when;
}

export function slotBoard(
  visits: Visits, roster: Roster, records: Returns, reviews: Review,
  campaign: Campaign, target: Target,
): TargetBoard {
  const plan = currentPlan(visits, target.district);
  const entries = targetReturns(records, campaign.id, target.id);
  const rows: SlotBoardRow[] = (plan?.slots ?? []).map(slot => ({
    id: slot.id, label: slot.label, start: slot.start, end: slot.end,
    state: "missing" as SlotState, duplicateCount: 0,
    appointments: Object.values(visits.appointments)
      .filter(appointment => appointment.campaign === campaign.id &&
        appointment.target === target.id && appointment.slot === slot.id)
      .sort((a, b) => a.created.when - b.created.when || a.id.localeCompare(b.id)),
  }));
  const rowById = new Map(rows.map(row => [row.id, row]));
  const candidates = new Map<string, SlotVisitRecord[]>();
  const offSlot: TargetBoard["offSlot"] = [];
  const unattributed: FieldReturn[] = [];

  for (const entry of entries) {
    const attribution = attributeReturn(visits, roster, plan, entry);
    const row = attribution.slotId ? rowById.get(attribution.slotId) : undefined;
    if (!attribution.slotId || !row) {
      unattributed.push(entry);
      continue;
    }
    if (!attribution.within) {
      offSlot.push({ entry, slotId: attribution.slotId });
    }
    if (entry.status === "pending" && !row.pendingEntry) {
      row.pendingEntry = entry;
    }
    if (entry.status === "returned") {
      const decision = decisionOf(reviews, entry);
      if (!row.returnedEntry ||
        decisionTime(decision, entry) > decisionTime(row.returnedDecision, row.returnedEntry)) {
        row.returnedEntry = entry;
        row.returnedDecision = decision;
      }
    }
    const decision = effectiveDecision(visits, roster, reviews, entry);
    if (decision && attribution.within) {
      const record: SlotVisitRecord = {
        slot: row.id, label: row.label, start: row.start, end: row.end,
        entry, decision, duplicateIds: [],
      };
      const group = candidates.get(row.id) ?? [];
      group.push(record);
      candidates.set(row.id, group);
    }
  }

  const canonicalVisits: SlotVisitRecord[] = [];
  for (const row of rows) {
    const group = (candidates.get(row.id) ?? []).sort((a, b) =>
      decisionTime(a.decision, a.entry) - decisionTime(b.decision, b.entry) ||
      a.entry.received.when - b.entry.received.when ||
      a.entry.id.localeCompare(b.entry.id));
    if (group.length > 0) {
      const canonical = group[0]!;
      canonical.duplicateIds = group.slice(1).map(item => item.entry.id);
      row.canonical = canonical;
      row.duplicateCount = group.length - 1;
      row.state = "confirmed";
      canonicalVisits.push(canonical);
    } else if (row.pendingEntry) {
      row.state = "pending";
    } else if (row.returnedEntry) {
      row.state = "returned";
    }
  }
  canonicalVisits.sort((a, b) => a.start - b.start || a.slot.localeCompare(b.slot));
  return { plan, rows, canonicalVisits, offSlot, unattributed };
}

export interface CoverageVisitRef {
  slot: string;
  label: string;
  submission: string;
  decision: string;
  outcome: Outcome;
  observed: number;
}
export type CoverageBasisKind = "accepted-return" | "questionnaire" | "slot-visits";
export interface CoverageBasis {
  kind: CoverageBasisKind;
  /** 支撑覆盖结论的主回执（答卷结案时为有效答卷；全未遇见时为最后一个时段的真实访问） */
  submission: string;
  decision: string;
  visits: CoverageVisitRef[];
}

export function toVisitRef(record: SlotVisitRecord): CoverageVisitRef {
  return {
    slot: record.slot, label: record.label,
    submission: record.entry.id, decision: record.decision.id,
    outcome: record.entry.outcome, observed: record.entry.observed,
  };
}

export interface BasisResult {
  basis?: CoverageBasis;
  missingSlots: string[];
  board: TargetBoard;
}

/**
 * 计算对象的覆盖依据：
 * 1. 任一已接受的采集答卷（collected）→ 以该答卷结案（questionnaire），
 *    先确认的答卷为准，后到回执不能倒回该结论；
 * 2. 设有时段计划但无有效答卷 → 每个要求时段都要有一条去重后的真实确认访问
 *    （slot-visits），缺一即列出未完成时段；
 * 3. 区域未设计时段计划 → 保持基线语义：任一已接受回执即覆盖。
 */
export function coverageBasisFor(
  visits: Visits, roster: Roster, records: Returns, reviews: Review,
  campaign: Campaign, target: Target,
): BasisResult {
  const board = slotBoard(visits, roster, records, reviews, campaign, target);
  const collected = targetReturns(records, campaign.id, target.id)
    .map(entry => ({ entry, decision: effectiveDecision(visits, roster, reviews, entry) }))
    .filter((item): item is { entry: FieldReturn; decision: Decision } =>
      item.entry.outcome === "collected" && item.decision !== undefined)
    .sort((a, b) => a.decision.stamp.when - b.decision.stamp.when ||
      a.entry.received.when - b.entry.received.when || a.entry.id.localeCompare(b.entry.id));
  const winner = collected[0];
  if (winner) {
    return {
      basis: {
        kind: "questionnaire", submission: winner.entry.id, decision: winner.decision.id,
        visits: board.canonicalVisits.map(toVisitRef),
      },
      missingSlots: [], board,
    };
  }
  if (board.plan) {
    const missingSlots = board.rows.filter(row => row.state !== "confirmed").map(row => row.id);
    if (missingSlots.length === 0 && board.canonicalVisits.length > 0) {
      const last = board.canonicalVisits[board.canonicalVisits.length - 1]!;
      return {
        basis: {
          kind: "slot-visits", submission: last.entry.id, decision: last.decision.id,
          visits: board.canonicalVisits.map(toVisitRef),
        },
        missingSlots: [], board,
      };
    }
    return { missingSlots, board };
  }
  const accepted = targetReturns(records, campaign.id, target.id).filter(entry => entry.status === "accepted");
  const first = accepted[0];
  if (first) {
    const decision = decisionOf(reviews, first);
    return {
      basis: {
        kind: "accepted-return", submission: first.id, decision: decision?.id ?? "", visits: [],
      },
      missingSlots: [], board,
    };
  }
  return { missingSlots: [], board };
}

export interface SlotSummary {
  plan?: string;
  required: number;
  confirmed: number;
  slots: {
    id: string;
    label: string;
    state: SlotState;
    submission?: string;
    outcome?: Outcome;
    duplicates: number;
  }[];
}

export function slotSummary(
  visits: Visits, roster: Roster, records: Returns, reviews: Review,
  campaign: Campaign, target: Target,
): SlotSummary {
  const board = slotBoard(visits, roster, records, reviews, campaign, target);
  return {
    plan: board.plan?.id,
    required: board.rows.length,
    confirmed: board.rows.filter(row => row.state === "confirmed").length,
    slots: board.rows.map(row => ({
      id: row.id, label: row.label, state: row.state,
      submission: row.canonical?.entry.id,
      outcome: row.canonical?.entry.outcome,
      duplicates: row.duplicateCount,
    })),
  };
}

/** 供核验使用：计划指纹与结构引用。 */
export function planHash(plan: VisitPlan): string {
  return digest({ id: plan.id, campaign: plan.campaign, district: plan.district, slots: plan.slots });
}

/* 同义导出名，便于按不同命名习惯直接复用领域层。 */
export {
  createPlan as createVisitPlan,
  createPlan as defineVisitPlan,
  createPlan as setVisitPlan,
  slotBoard as visitSlotBoard,
  slotBoard as targetVisitBoard,
  coverageBasisFor as visitCoverageBasis,
  createAppointment as bookAppointment,
  cancelAppointment as removeAppointment,
};
