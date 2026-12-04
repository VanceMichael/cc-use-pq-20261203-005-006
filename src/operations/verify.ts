import { checkIntakeRows } from "../frame/import_receipts.js";
import { digest } from "../core/values.js";
import { targetReturns } from "../field/returns.js";
import type { Campaign } from "../frame/directory.js";
import type { Book } from "../store/book.js";

export interface Finding {
  campaign:string;
  subject:string;
  code:string;
}
function verifyFrame(campaign:Campaign):boolean {
  return !campaign.sealed || campaign.sealed.digest===digest({
    id:campaign.id,districts:campaign.districts,targets:campaign.targets});
}
export function verifyBook(state:Book):Finding[] {
  const output:Finding[]=[];
  const shifts=Object.values(state.roster.shifts);
  const assignments=Object.values(state.roster.assignments);
  const packets=Object.values(state.roster.packets);
  const returns=Object.values(state.records.entries);
  const decisions=Object.values(state.review.decisions);
  const closures=Object.values(state.publications.closures);
  function flag(ok:unknown,campaign:string,subject:string,code:string):void {
    if (!ok) {
      output.push({campaign,subject,code});
    }
  }
  for (const campaign of Object.values(state.directory.campaigns)) {
    const id=campaign.id;
    flag(verifyFrame(campaign),id,id,"FRAME_HASH");
    for (const issue of checkIntakeRows(campaign,state.intakes)) {
      output.push({campaign:id,subject:issue.id,code:issue.problem});
    }
    for (const target of Object.values(campaign.targets)) {
      const assigned=assignments.filter(x=>x.campaign===id && x.target===target.id && !x.withdrawn);
      const results=targetReturns(state.records,id,target.id);
      const pending=results.filter(x=>x.status==="pending");
      // 同一班次不得为同一对象保留两份有效派工；不同时段班次允许各有一份（白天/傍晚复访）。
      const shiftLoadCounts=new Map<string,number>();
      for (const task of assigned) {
        shiftLoadCounts.set(task.shift,(shiftLoadCounts.get(task.shift)??0)+1);
      }
      flag([...shiftLoadCounts.values()].every(count=>count<=1),id,target.id,"ASSIGNMENT_OVERLAP");
      flag(pending.length<=1,id,target.id,"RETURN_OVERLAP");
      flag(campaign.districts[target.district],id,target.id,"TARGET_DISTRICT");
      for (const task of assigned) {
        if (task.completed) {
          const done=results.some(row=>row.assignment===task.id && row.status==="accepted");
          flag(done,id,target.id,"COMPLETE_WITHOUT_ACCEPT");
        }
      }
    }
    for (const shift of shifts.filter(x=>x.campaign===id)) {
      const load=assignments.filter(x=>x.shift===shift.id && !x.withdrawn);
      flag(load.length<=shift.capacity,id,shift.id,"OVER_CAPACITY");
      flag(load.every(x=>x.worker===shift.worker && x.district===shift.district && x.campaign===id),id,shift.id,"SHIFT_SCOPE");
    }
  }
  for (const packet of packets) {
    const {digest:hash,...terms}=packet;
    flag(hash===digest(terms),packet.campaign,packet.id,"PACKET_HASH");
    flag(state.directory.campaigns[packet.campaign]?.sealed?.digest===packet.frame,
      packet.campaign,packet.id,"PACKET_FRAME");
    flag(state.forms.versions[packet.schema]?.campaign===packet.campaign,packet.campaign,packet.id,"PACKET_FORM");
    for (const row of packet.entries) {
      const task=state.roster.assignments[row.assignment];
      flag(task?.target===row.target && task.campaign===packet.campaign &&
        task.shift===packet.shift && task.worker===packet.worker,packet.campaign,packet.id,"PACKET_ASSIGNMENT");
    }
  }
  for (const row of returns) {
    const {hash,status,...terms}=row;
    flag(hash===digest(terms),row.campaign,row.id,"RETURN_HASH");
    const packet=state.roster.packets[row.packet];
    flag(packet?.entries.some(x=>x.target===row.target && x.assignment===row.assignment) &&
      packet.worker===row.agent,row.campaign,row.id,"RETURN_PACKET");
    if (status==="accepted" || status==="returned") {
      const votes=decisions.filter(x=>x.submission===row.id);
      flag(votes.length===1 && votes[0]?.submissionHash===hash &&
        votes[0].result===(status==="accepted" ? "accept" : "send-back"),row.campaign,row.id,"RETURN_REVIEW");
    }
    if (row.replaces) {
      const parent=state.records.entries[row.replaces];
      flag(parent?.target===row.target && parent.assignment===row.assignment &&
        parent.status==="returned",row.campaign,row.id,"RETURN_PREDECESSOR");
    }
  }
  for (const decision of decisions) {
    const {hash,...terms}=decision;
    flag(hash===digest(terms) && state.records.entries[decision.submission]?.hash===decision.submissionHash,
      decision.campaign,decision.id,"DECISION_LINK");
  }
  for (const plan of Object.values(state.visits.plans)) {
    const {hash,stamp,...terms}=plan;
    flag(hash===digest(terms),plan.campaign,plan.id,"PLAN_HASH");
    const campaign=state.directory.campaigns[plan.campaign];
    flag(Boolean(campaign?.districts[plan.district]),plan.campaign,plan.id,"PLAN_SCOPE");
    const slotIds=plan.slots.map(slot=>slot.id);
    flag(new Set(slotIds).size===slotIds.length && plan.slots.every(slot=>slot.end>slot.start),
      plan.campaign,plan.id,"PLAN_SLOT");
    for (const slot of plan.slots) {
      flag(slot.start>=campaign?.opens! && slot.end<=campaign?.closes!,plan.campaign,plan.id,"PLAN_WINDOW");
    }
  }
  for (const appointment of Object.values(state.visits.appointments)) {
    const campaign=state.directory.campaigns[appointment.campaign];
    flag(Boolean(campaign?.districts[appointment.district] && campaign.targets[appointment.target]),
      appointment.campaign,appointment.id,"APPOINTMENT_SCOPE");
    const plan=state.visits.plans[appointment.plan];
    flag(Boolean(plan && plan.campaign===appointment.campaign && plan.district===appointment.district &&
      plan.slots.some(slot=>slot.id===appointment.slot)),appointment.campaign,appointment.id,"APPOINTMENT_PLAN");
    if (appointment.assignment) {
      const task=state.roster.assignments[appointment.assignment];
      flag(Boolean(task && task.campaign===appointment.campaign && task.target===appointment.target &&
        task.appointment===appointment.id),appointment.campaign,appointment.id,"APPOINTMENT_ASSIGNMENT");
    }
    if (appointment.shift) {
      const shift=state.roster.shifts[appointment.shift];
      flag(Boolean(shift && shift.campaign===appointment.campaign && shift.district===appointment.district),
        appointment.campaign,appointment.id,"APPOINTMENT_SHIFT");
    }
    if (appointment.supersedes) {
      const previous=state.visits.appointments[appointment.supersedes];
      flag(Boolean(previous && previous.target===appointment.target && previous.status==="rescheduled"),
        appointment.campaign,appointment.id,"APPOINTMENT_CHAIN");
    }
    if (appointment.visit) {
      const linked=state.records.entries[appointment.visit];
      flag(Boolean(linked && linked.target===appointment.target && linked.status==="accepted"),
        appointment.campaign,appointment.id,"APPOINTMENT_VISIT");
    }
  }
  for (const [district,planId] of Object.entries(state.visits.current)) {
    flag(Boolean(state.visits.plans[planId]?.district===district),"",district,"PLAN_CURRENT");
  }
  for (const closure of closures) {
    const {hash,...terms}=closure;
    flag(hash===digest(terms),closure.campaign,closure.id,"CLOSURE_HASH");
    flag(state.directory.campaigns[closure.campaign]?.sealed?.digest===closure.frame,
      closure.campaign,closure.id,"CLOSURE_FRAME");
    for (const item of closure.coverage) {
      flag(state.records.entries[item.submission]?.hash===item.returnHash &&
        state.review.decisions[item.decision]?.hash===item.reviewHash,closure.campaign,closure.id,"CLOSURE_LINK");
      for (const ref of item.basis?.visits ?? []) {
        const linkedReturn=state.records.entries[ref.submission];
        const linkedDecision=state.review.decisions[ref.decision];
        flag(Boolean(linkedReturn && linkedReturn.status==="accepted" &&
          linkedDecision?.submission===ref.submission && linkedDecision.result==="accept"),
          closure.campaign,closure.id,"CLOSURE_VISIT_LINK");
      }
    }
  }
  for (const release of Object.values(state.publications.releases)) {
    const {hash,...terms}=release;
    flag(hash===digest(terms),release.campaign,release.id,"RELEASE_HASH");
    flag(release.districts.every(item=>state.publications.closures[item.closure]?.hash===item.digest),
      release.campaign,release.id,"RELEASE_LINK");
  }
  return output.sort((a,b)=>a.campaign.localeCompare(b.campaign) || a.subject.localeCompare(b.subject) || a.code.localeCompare(b.code));
}
