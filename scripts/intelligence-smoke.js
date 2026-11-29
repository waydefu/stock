import {FEEDS} from "../server/intelligence/contract.js";
import {readIntelligenceSnapshot,replaySnapshots,appendSnapshot} from "../server/intelligence/application.js";
import {createPublicIntelligence} from "../server/intelligence/public-feeds.js";

// One bounded, explicitly invoked public read. No scheduler, trigger delivery, or trade access.
const intelligence=createPublicIntelligence({transport:fetch,now:Date.now});
let history=[],allOk=true;
for(const source of Object.keys(FEEDS)){
  const result=await readIntelligenceSnapshot({intelligence,now:Date.now,source});
  if(!result.ok){allOk=false;console.log(JSON.stringify({source,...result}));continue;}
  const appended=appendSnapshot(history,result.snapshot,result.evaluatedAt);
  if(!appended.ok){allOk=false;console.log(JSON.stringify({source,...appended}));continue;}
  history=appended.history;
  const replay=replaySnapshots(history,result.evaluatedAt);
  const own=replay.events.filter(e=>e.source===source);
  console.log(JSON.stringify({ok:true,mode:result.mode,source,sourceUrl:FEEDS[source].url,fetchedAt:result.snapshot.fetchedAt,observations:own.length,fresh:own.filter(e=>e.quality==="FRESH").length,latestPublishedAt:Math.max(...own.map(e=>e.publishedAt)),status:appended.status,triggerCount:appended.triggers.length}));
}
if(!allOk)process.exitCode=1;
