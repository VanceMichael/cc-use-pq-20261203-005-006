# 农业现场登记台账

清查协调员导入分区名录、留存来源凭单和分配登记任务。登记员领取离线工作包，回来后上送现场回执。审核员按现场回执逐项核对，协调员处理未结的现场异常。登记期结束后按区封存，发布员汇总成可复核的发布件。

服务只读取本机台账。演示对象、地点、指标和凭证全部为合成数据。名录填写现场定位的代号即可，示例无需姓名、电话、身份证号或真实地理坐标。凭证只记录摘要，文件本体由登记单位保管。

## 运行

需要 Node.js 22.16 或以上版本。按锁文件准备开发依赖后，使用以下入口：

```sh
npm run build
npm test
npm run acceptance
PORT=3030 npm start -- ./field.sqlite
```

验收在本机临时服务中实际办理缺项退回、离线上送、审核、两个区域封存和汇总。正式服务只监听回环地址，参数可指定台账路径和端口，也支持通过 `PORT` 设置端口。SQLite 保存当前状态、写请求回执及操作编号。用 `node --disable-warning=ExperimentalWarning dist/src/cli.js verify ./field.sqlite` 可核对来源摘要和各阶段引用。生产高并发部署前要评估整体台账大小与一次提交时的读写开销。

## 本机服务契约

业务请求通过可信本机调用端发起。角色分为 `coordinator`、`enumerator`、`reviewer`、`publisher`。接入网关时由网关认证并设置 `X-Census-User`、`X-Census-Role`、`X-Census-Districts`，客户端原始同名头应被覆盖。`GET /health` 无需业务身份。

办理接口为 `POST /commands`，JSON 字段为 `command`、`data`、`key` 和可选的 `expected` 序号。重发相同请求号、相同数据和同一权限范围可读回原回执，换成不同业务请求要用新的号。每个成功写入占用一个全局递增序号，失败请求不占序号。

- `campaign.open` 输入批次编号、名称、登记起止时间和区划。随后 `frame.import` 以区域为单位登记 `id,district,label,fromHash,rows`，`rows` 每项带 `id,district,kind,sector,locator`。全部区域导入后，`frame.seal` 冻结名录。在新系统中所有对象号码都是批次内唯一号码。
- `form.publish` 为登记对象类型配置字段及版本生效时刻。对象类型为 `household`、`enterprise`、`committee`、`township`。指标为 `areaSqm`、`headCount`、`workers`。每条指标配置包含 `metric,label,min,max,required`，其中前者用于实际回传键名。
- `shift.create` 登记班次、区域、人员与上限。可通过 `assignment.create` 派工，或先 `POST /assignment-preview` 检查多对象和班次，再用预览的摘要执行 `assignment.batch`。撤回有待审核回执的派工前，应先处理原回执。
- `packet.issue` 以 `id,shift,forTime,targets` 领取离线工作包。`return.ingest` 以 `id,packet,packetHash,rows` 上传，任何一行不合法都不入库。行需有 `id,target,observed,outcome,evidence`，可报 `collected`、`absent`、`refused` 或 `outside-scope`。填报带 `answers`，未填报说明 `reason`。现场采集取该时刻生效的表，宽限到现场结束后两天。介于两个版本的离线采集分别使用相应工作包。
- `review.decide` 以 `id,submission,hash,result,reason` 接受或退回回执。认定范围外需附独立凭证摘要 `evidence`。同一派工的复访在新行填写 `replaces`，已退回旧回执可查看。
- `incident.open`、`incident.claim`、`incident.note`、`incident.resolve` 用于现场异常。接手有截止时间，未结案件阻止对应区域封存。提供手工处理说明，坐标或来访事实仍须由正常登记和审核提交。
- `visit.plan` 在调查期开放时由协调员为某区设定需要的访问机会：`id,district,slots`，每项时段为 `id,label,start,end` 的绝对毫秒窗口，编号唯一、窗口须落在登记期内且互不重叠（如白天 `day` 与傍晚 `evening`）。计划按编号留存指纹，同区可发布新版本，当前版本由 `visits.current` 指向。未设定计划的区保持基线语义：任一已接受回执即覆盖。
- `appointment.create` 以 `id,target,slot` 为一户在某个时段建立预约，可带 `plan`（缺省取该区当前计划）、`shift` 与 `assignment`：给出已存在派工则双向回填时段链路；给出新 `assignment` 编号和 `shift` 则按既有派工规则建单；只给 `shift` 时以预约号加 `-task` 建派工。也可先 `assignment.create` 再以 `appointment` 字段挂接。同一对象可在不同时段班次各有有效派工；同一班次不得重复派给同一对象。
- `appointment.reschedule` 以 `id,newId,reason` 改约，可覆盖 `slot/plan/shift/assignment`：原预约置 `rescheduled` 并以 `supersedes` 接链保留，原开放派工在无待审回执时随改约撤回，新预约通常在新班次另开派工。`appointment.cancel` 以 `id,reason` 取消，开放派工一并撤回；有待审回执时须先审核或撤回回执。
- 有效访问按“实际采集时刻 + 当时生效的时段/派工/预约链路”归属：回执经工作包回到派工，派工携带预约时段；采集时刻落在该时段窗口内才算按约上门。同一对象同一时段的多条已确认回执只取最早审核确认的一条为该时段代表，其余记为重复；采集时刻不在所约时段窗口的回执记入 `offSlot`，不补时段；派工已撤回或预约已取消/改约的回执不计有效访问。预约本身永远不计访问次数。
- 审核接受 `absent`（未遇见）等回执只确认这一次真实访问并把对应预约置 `visited`，不会把对象直接判为覆盖结案，下一位登记员可在时段看板看到仍缺的时段。若某时段回访采到 `collected` 有效答卷并被接受，该答卷成为对象的覆盖依据（`basis.kind=questionnaire`），同时释放该对象其余仍有效的预约（置 `released`）；之后其他班次晚到的回执仍可入库审核，但不能倒回或替换已确认的答卷结论。
- 全区对象有接受回执、现场异常办结且登记期结束才可 `district.close`。在有时段计划的区，覆盖依据有两种：有效答卷（`questionnaire`），或每个要求时段都有一条去重后的真实确认访问（`slot-visits`）；封存凭据的 `coverage[].basis` 逐时段列明支撑访问的回执、审核决定、结果与采集时刻，缺时段时 `COVERAGE_OPEN` 消息列出待完成时段。所有区域封存后，`release.publish` 产生一次发布。小计保留各类访问结果和每个指标有效数，未采集以空白表示，实际零值保留为零。

查询以 `/campaigns/{campaign}` 开头。用 `/district/{district}`、`/monitor/{district}`、`/tasks`、`/review/{district}` 查看分区进度、临期待办和审核队列。用 `/visit-board/{district}` 查看各区对象的时段完成计数，用 `/visit/{district}/{target}` 查看单对象的预约链、每条回执的时段归属、重复/脱段标记与覆盖依据（登记员凭本区权限即可查看跨班次此前上门情况），用 `/schedule/{district}` 查看各班次工位占用/空余和仍缺时段、可重新分配的对象，用 `/closure/{district}` 查看封存凭据及其逐时段真实访问清单。用 `/target/{id}`、`/return/{id}`、`/events` 查看可授权材料和操作记录。用 `/intakes/{district}`、`/assignment-batches/{district}`、`/incidents/{district}` 追溯来源与处置。班次或审核期间汇总由 `/attendance/{district}`（含每班 `free` 空余工位）、`/review-report/{district}` 提供。用 `/release/{id}`、`/release/{id}/verify`、`/export/{id}`、`/provenance/{id}/{district}` 查看汇总、校验、CSV 和有权查看的分区出处（出处 `coverage[].basis` 区分有效答卷结案与全时段未遇见访问链）。时间均为毫秒时间戳，区间左闭右开。
