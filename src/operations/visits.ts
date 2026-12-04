import { code, inDistrict, need, permission, present } from "../core/values.js";
import type { Actor } from "../core/values.js";
import { districtTargets, getCampaign } from "../frame/directory.js";
import { shiftLoad } from "../field/roster.js";
import { targetReturns } from "../field/returns.js";
import { closureFor } from "../release/publication.js";
import {
  attributeReturn, coverageBasisFor, currentPlan, slotBoard, slotSummary,
} from "../field/visits.js";
import type { SlotBoardRow } from "../field/visits.js";
import type { BookStore } from "../store/book.js";

function serializeRow(row: SlotBoardRow) {
  return {
    id: row.id,
    label: row.label,
    start: row.start,
    end: row.end,
    state: row.state,
    duplicateCount: row.duplicateCount,
    canonical: row.canonical ? {
      submission: row.canonical.entry.id,
      hash: row.canonical.entry.hash,
      outcome: row.canonical.entry.outcome,
      observed: row.canonical.entry.observed,
      agent: row.canonical.entry.agent,
      decision: row.canonical.decision.id,
      decisionResult: row.canonical.decision.result,
      duplicates: row.canonical.duplicateIds,
    } : undefined,
    pending: row.pendingEntry ? {
      submission: row.pendingEntry.id, outcome: row.pendingEntry.outcome,
      observed: row.pendingEntry.observed, agent: row.pendingEntry.agent,
    } : undefined,
    returned: row.returnedEntry ? {
      submission: row.returnedEntry.id, outcome: row.returnedEntry.outcome,
      observed: row.returnedEntry.observed, agent: row.returnedEntry.agent,
      decision: row.returnedDecision?.id, reason: row.returnedDecision?.finding.reason,
    } : undefined,
    appointments: row.appointments,
  };
}

/** 区级访问看板：每个对象各时段的完成状态，供协调员与跨班次登记员核对。 */
export function visitBoardView(store: BookStore, actor: Actor, campaignId: string, districtInput: string) {
  permission(actor, "coordinator", "reviewer", "enumerator", "publisher");
  const district = code(districtInput, "调查区");
  inDistrict(actor, district);
  const { state, sequence, now } = store.read();
  const campaign = getCampaign(state.directory, campaignId);
  present(campaign.districts[district], "调查区");
  const plan = currentPlan(state.visits, district);
  const items = districtTargets(campaign, district).map(target => {
    const summary = slotSummary(state.visits, state.roster, state.records, state.review, campaign, target);
    const basis = coverageBasisFor(state.visits, state.roster, state.records, state.review, campaign, target).basis;
    return {
      id: target.id, kind: target.kind, sector: target.sector, locator: target.locator,
      covered: Boolean(basis), basis: basis?.kind,
      required: summary.required, confirmed: summary.confirmed, slots: summary.slots,
    };
  });
  return {
    sequence, viewedAt: now, campaign: campaign.id, district,
    plan: plan ? { id: plan.id, stamp: plan.stamp, slots: plan.slots } : undefined,
    counts: {
      targets: items.length,
      covered: items.filter(item => item.covered).length,
      slotsRequired: items.reduce((sum, item) => sum + item.required, 0),
      slotsConfirmed: items.reduce((sum, item) => sum + item.confirmed, 0),
    },
    items,
  };
}

/** 区级预约清单：当前时段计划与该区全部预约（含改约/取消/释放链）。 */
export function appointmentsView(store: BookStore, actor: Actor, campaignId: string, districtInput: string) {
  permission(actor, "coordinator", "reviewer", "enumerator", "publisher");
  const district = code(districtInput, "调查区");
  inDistrict(actor, district);
  const { state, sequence, now } = store.read();
  const campaign = getCampaign(state.directory, campaignId);
  present(campaign.districts[district], "调查区");
  const plan = currentPlan(state.visits, district);
  const appointments = Object.values(state.visits.appointments)
    .filter(appointment => appointment.campaign === campaign.id && appointment.district === district)
    .sort((a, b) => a.created.when - b.created.when || a.id.localeCompare(b.id));
  return {
    sequence, viewedAt: now, campaign: campaign.id, district,
    plan: plan ? { id: plan.id, stamp: plan.stamp, slots: plan.slots } : undefined,
    appointments,
  };
}

/** 单对象完整预约/访问链：不同班次登记员由此看到此前是否上门、还缺哪个时段。 */
export function visitDetailView(
  store: BookStore, actor: Actor, campaignId: string, districtInput: string, targetInput: string,
) {
  permission(actor, "coordinator", "reviewer", "enumerator", "publisher");
  const district = code(districtInput, "调查区");
  inDistrict(actor, district);
  const targetId = code(targetInput, "调查对象");
  const { state, sequence, now } = store.read();
  const campaign = getCampaign(state.directory, campaignId);
  present(campaign.districts[district], "调查区");
  const target = present(campaign.targets[targetId], "调查对象");
  need(target.district === district, "DISTRICT", "对象不属于该区域", 403);
  const board = slotBoard(state.visits, state.roster, state.records, state.review, campaign, target);
  const basisResult = coverageBasisFor(state.visits, state.roster, state.records, state.review, campaign, target);
  const appointments = Object.values(state.visits.appointments)
    .filter(appointment => appointment.campaign === campaign.id && appointment.target === target.id)
    .sort((a, b) => a.created.when - b.created.when || a.id.localeCompare(b.id));
  const returns = targetReturns(state.records, campaign.id, target.id).map(entry => ({
    entry,
    attribution: attributeReturn(state.visits, state.roster, board.plan, entry),
    decision: Object.values(state.review.decisions).find(decision => decision.submission === entry.id),
  }));
  return {
    sequence, viewedAt: now, campaign: campaign.id, district, target,
    plan: board.plan ? { id: board.plan.id, stamp: board.plan.stamp, slots: board.plan.slots } : undefined,
    basis: basisResult.basis,
    missingSlots: basisResult.missingSlots,
    slots: board.rows.map(serializeRow),
    offSlot: board.offSlot.map(item => ({ submission: item.entry.id, observed: item.entry.observed, slot: item.slotId })),
    unattributed: board.unattributed.map(entry => entry.id),
    appointments,
    returns,
  };
}

/** 班表视图：每个班次的工位占用/空余，以及仍有时段未完成、可重新分配的对象。 */
export function scheduleBoardView(store: BookStore, actor: Actor, campaignId: string, districtInput: string) {
  permission(actor, "coordinator", "reviewer");
  const district = code(districtInput, "调查区");
  inDistrict(actor, district);
  const { state, sequence, now } = store.read();
  const campaign = getCampaign(state.directory, campaignId);
  present(campaign.districts[district], "调查区");
  const shifts = Object.values(state.roster.shifts)
    .filter(shift => shift.campaign === campaign.id && shift.district === district)
    .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  const rows = shifts.map(shift => {
    const tasks = shiftLoad(state.roster, shift.id);
    const assignments = tasks.map(task => {
      const target = campaign.targets[task.target];
      const appointment = task.appointment ? state.visits.appointments[task.appointment] : undefined;
      const latest = targetReturns(state.records, campaign.id, task.target).at(-1);
      return {
        id: task.id,
        target: task.target,
        locator: target?.locator,
        worker: task.worker,
        slot: task.slot ?? appointment?.slot,
        appointment: task.appointment,
        appointmentStatus: appointment?.status,
        assignedAt: task.assigned.when,
        completed: task.completed,
        latestReturn: latest?.id,
        latestStatus: latest?.status,
        latestOutcome: latest?.outcome,
      };
    });
    return {
      id: shift.id, worker: shift.worker, start: shift.start, end: shift.end,
      capacity: shift.capacity, used: tasks.length, free: Math.max(0, shift.capacity - tasks.length),
      assignments,
    };
  });
  const reassignable = districtTargets(campaign, district).map(target => {
    const board = slotBoard(state.visits, state.roster, state.records, state.review, campaign, target);
    if (!board.plan) {
      return undefined;
    }
    const missing = board.rows.filter(row => row.state !== "confirmed");
    if (missing.length === 0) {
      return undefined;
    }
    return {
      id: target.id, locator: target.locator, kind: target.kind,
      missingSlots: missing.map(row => ({ id: row.id, label: row.label, start: row.start, end: row.end, state: row.state })),
      activeAppointments: missing.flatMap(row => row.appointments
        .filter(appointment => appointment.status === "active")
        .map(appointment => ({ id: appointment.id, slot: appointment.slot, shift: appointment.shift }))),
    };
  }).filter((item): item is NonNullable<typeof item> => item !== undefined);
  return { sequence, viewedAt: now, campaign: campaign.id, district, rows, reassignable };
}

/** 封存凭据详情：封存/发布人员由此分辨有效答卷复访与仅有的已审核未遇见回执链。 */
export function closureDetailView(store: BookStore, actor: Actor, campaignId: string, districtInput: string) {
  permission(actor, "coordinator", "reviewer", "publisher");
  const district = code(districtInput, "调查区");
  inDistrict(actor, district);
  const { state, sequence, now } = store.read();
  const campaign = getCampaign(state.directory, campaignId);
  present(campaign.districts[district], "调查区");
  const closure = present(closureFor(state.publications, campaign.id, district), "该区域尚未封存");
  return { sequence, viewedAt: now, campaign: campaign.id, district, closure };
}
