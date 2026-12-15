# 案例步驟的事件驅動播放

`VOICE-E2E-SCENARIO-001-DEV-2` 以 `origin/dev` 的 `610d5af78d638c78b8a8c5f5c56624a199d32911` 為基準。[時間線](./timeline.mjs) 和 `35df13f3c9291f1d93fbaf20f91bf37b23a61768` 相同。原卡 `VOICE-E2E-SCENARIO-001` 保留正式 UA 接線、受控 hosted 通話與交接驗收。本卡只處理行程內的案例步驟。

## 接線前的三個反例

基準只有編譯器及 reducer，尚無播放端。下列離線 probe 在儲存庫根目錄重跑，Node.js 22.23.2 退出 0。它用通話觀測替身檢查正式函式，沒有播放音檔。

- `early utt_c03_01 missing_event`。VA-C03 能取出更正輪次，但沒有回讀完成觀測。僅依步序就會提前要求播放。真實語料也缺該輪音檔，兩個條件要分開驗證。
- `equal connected_after_withdrawal waiting event_timeout`。ACK 在 10 ms 租約期限到達。reducer 拒絕它，等待仍留在原狀。需以單調時鐘補 tick 才能在無後續回呼時結束等待。
- `replay 2 1`。相同回讀回呼各自從舊快照處理會得到兩次接受，若每次都發指令就會重播。沿用上次結果則只接受一次。

```sh
timeout 15s node --input-type=module <<'JS'
import {beginWait,compileCase,createTimelineState,runTimeline} from "./tests/e2e/voice-audio/scenario/timeline.mjs";
const callIdHash = "call", e = (type,atMs,fields) => ({type,atMs,callIdHash,...fields});
const {state} = runTimeline([e("sip_invite",0),e("sip_answer",1),e("bridge_join",2,{bridgeIdHash:"b"}),e("rtp_first_frame",3,{direction:"in"}),e("session_ready",4,{sessionIdHash:"s"})],createTimelineState());
const [readback,reply] = compileCase("VA-C03").steps;
const wait = beginWait(state, {type:"proposal_presented",callIdHash,eventRef:readback.event_ref},100);
console.log("early",reply.turn_id,runTimeline([],wait).gaps[0].reason);
const attempt = {attemptIdHash:"a",leaseIdHash:"l",ownerIdHash:"o",agentChannelIdHash:"ch"};
const answered = runTimeline([e("handoff_requested",5,{...attempt,queueIdHash:"q",deadlineMs:10}),e("handoff_connected",7,attempt)],state).state;
const ack = e("handoff_media_ack",10,attempt);
const late = runTimeline([ack],beginWait(answered,{type:ack.type,callIdHash},3));
console.log("equal",late.rejections[0].code,late.state.waits.at(-1).status,runTimeline([{type:"tick",atMs:10}],late.state).gaps[0].reason);
const done = e("proposal_presented",6,{eventRef:readback.event_ref,proposalIdHash:"p",proposalVersion:1,playbackIdHash:"pb",playbackGeneration:1,expiresMs:20});
const accepts = batch => batch.outcomes.filter(x=>x.accepted).length;
console.log("replay",[done,done].map(x=>accepts(runTimeline([x],wait))).reduce((a,b)=>a+b),accepts(runTimeline([done,done],wait)));
JS
```
