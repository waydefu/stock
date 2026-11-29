import {equalEvent,failure,normalizeFeed,validateSnapshot,validSource,validTimestamp,MAX_SNAPSHOT_AGE_MS} from "./contract.js";

const MAX_HISTORY=256,MAX_TRIGGERS=5;
// The caller owns durable storage. This bounded, immutable-by-copy reducer never silently evicts
// observations, performs I/O, or revises a prior point-in-time state.
function replay(history,asOf){
  if(!Array.isArray(history)||history.length>MAX_HISTORY||!validTimestamp(asOf))return failure("INVALID_HISTORY");
  const allEvents=new Map(),priorVersions=new Map(),visibleEvents=new Map(),sources=new Map(),snapshots=[];
  let previousTime=-1;
  for(const input of history){
    const checked=validateSnapshot(input);
    if(!checked.ok)return failure("INVALID_HISTORY");
    const snapshot=checked.snapshot;
    if(snapshot.fetchedAt<previousTime)return failure("INVALID_HISTORY_ORDER");
    previousTime=snapshot.fetchedAt;
    const previous=sources.get(snapshot.source);
    if(previous&&snapshot.fetchedAt<=previous.fetchedAt)return failure("INVALID_HISTORY_ORDER");
    sources.set(snapshot.source,snapshot);
    snapshots.push(snapshot);
    for(const event of snapshot.events){
      const old=allEvents.get(event.id);
      if(old&&event.sourceVersionAt<old.sourceVersionAt)return failure("EVENT_VERSION_REGRESSION");
      if(old&&equalEvent(old,event))continue;
      const versions=priorVersions.get(event.id)??[];
      // A previously observed superseded payload (e.g. A→B→A from publisher cache)
      // cannot prove a new correction and must not repeatedly trigger research.
      if(versions.some(seen=>equalEvent(seen,event)))return failure("EVENT_VERSION_REGRESSION");
      versions.push(event);priorVersions.set(event.id,versions);
      const revision={
        ...event,revision:(old?.revision??0)+1,
        firstObservedAt:old?.firstObservedAt??snapshot.fetchedAt,
        versionObservedAt:snapshot.fetchedAt
      };
      allEvents.set(event.id,revision);
      if(snapshot.fetchedAt<=asOf)visibleEvents.set(event.id,revision);
    }
  }
  return {ok:true,snapshots,sources,allEvents,priorVersions,visibleEvents};
}
export function replaySnapshots(history,asOf){
  const result=replay(history,asOf);
  if(!result.ok)return result;
  return {ok:true,asOf,events:[...result.visibleEvents.values()].map(e=>({...e,quality:asOf<e.expiresAt?"FRESH":"STALE"}))};
}
function identicalSnapshot(a,b){
  if(a.events.length!==b.events.length)return false;
  const events=new Map(b.events.map(e=>[e.id,e]));
  return a.events.every(e=>events.has(e.id)&&equalEvent(e,events.get(e.id)));
}
export function appendSnapshot(history,input,evaluatedAt){
  if(!validTimestamp(evaluatedAt))return failure("INVALID_CLOCK");
  const result=replay(history,evaluatedAt);
  if(!result.ok)return result;
  const checked=validateSnapshot(input);
  if(!checked.ok)return checked;
  const snapshot=checked.snapshot;
  const latest=result.snapshots.at(-1),previous=result.sources.get(snapshot.source);
  if(snapshot.fetchedAt>evaluatedAt||latest&&latest.fetchedAt>evaluatedAt)return failure("INVALID_CLOCK");
  if(evaluatedAt-snapshot.fetchedAt>=MAX_SNAPSHOT_AGE_MS)return failure("STALE_SNAPSHOT");
  // A replay of the same fetch at its original instant is idempotent, even if another
  // source has been observed afterwards. Same-time divergent data is an explicit conflict.
  if(previous&&previous.fetchedAt===snapshot.fetchedAt){
    return identicalSnapshot(previous,snapshot)?{ok:true,status:"DUPLICATE",history:result.snapshots,triggers:[]}:failure("CONFLICTING_SNAPSHOT");
  }
  if(latest&&snapshot.fetchedAt<latest.fetchedAt)return failure("INVALID_HISTORY_ORDER");
  if(result.snapshots.length>=MAX_HISTORY)return failure("HISTORY_CAPACITY");
  const triggers=[];
  for(const event of snapshot.events){
    const old=result.allEvents.get(event.id);
    if(old&&event.sourceVersionAt<old.sourceVersionAt)return failure("EVENT_VERSION_REGRESSION");
    if(old&&equalEvent(old,event))continue;
    if((result.priorVersions.get(event.id)??[]).some(seen=>equalEvent(seen,event)))return failure("EVENT_VERSION_REGRESSION");
    if(!previous||evaluatedAt>=event.expiresAt)continue;
    const revision=(old?.revision??0)+1;
    // Only typed metadata enters a research request. No headline, prose, URL, tool access,
    // trade direction, or order is carried by the trigger.
    triggers.push({schemaVersion:1,kind:"PUBLIC_EVENT_RESEARCH_REQUEST",eventId:event.id,source:event.source,eventKind:event.kind,revision,reason:old?"CORRECTION":"NEW_EVENT",publishedAt:event.publishedAt,sourceVersionAt:event.sourceVersionAt,observedAt:snapshot.fetchedAt,expiresAt:event.expiresAt});
  }
  const next=[...result.snapshots,snapshot];
  const status=!previous?"BASELINE":triggers.length>MAX_TRIGGERS?"HOLD_TRIGGER_BUDGET":triggers.length?"RESEARCH_REQUESTED":"NO_FRESH_CHANGE";
  return {ok:true,status,history:next,triggers:status==="RESEARCH_REQUESTED"?triggers:[]};
}
export async function readIntelligenceSnapshot({intelligence,now,source}){
  if(!validSource(source))return failure("UNSUPPORTED_SOURCE");
  if(typeof now!=="function"||typeof intelligence?.read!=="function")return failure("INVALID_PORT");
  let startedAt;
  try{startedAt=now();}catch{return failure("INVALID_CLOCK")}
  if(!validTimestamp(startedAt))return failure("INVALID_CLOCK");
  let reply;
  try{reply=await intelligence.read(source);}catch{return failure("NETWORK_ERROR")}
  let receivedAt;
  try{receivedAt=now();}catch{return failure("INVALID_CLOCK")}
  if(!validTimestamp(receivedAt)||receivedAt<startedAt)return failure("INVALID_CLOCK");
  if(!reply||typeof reply.ok!=="boolean")return failure("INVALID_RESPONSE");
  if(!reply.ok){
    const code=reply.code,retry=reply.retryAfterMs??null;
    if(typeof code!=="string"||!["INVALID_CLOCK","UNSUPPORTED_SOURCE","ADAPTER_UNAVAILABLE","IP_BANNED","RATE_LIMITED","BUSY","REQUEST_BUDGET_EXHAUSTED","POLL_INTERVAL","UNEXPECTED_REDIRECT","INVALID_CONTENT_TYPE","RESPONSE_TOO_LARGE","INVALID_RESPONSE","TIMEOUT","NETWORK_ERROR"].includes(code)&&!/^HTTP_[345]\d{2}$/.test(code)||retry!==null&&!validTimestamp(retry))return failure("INVALID_RESPONSE");
    return failure(code,retry);
  }
  if(reply.source!==source||!validTimestamp(reply.fetchedAt)||reply.fetchedAt<startedAt||reply.fetchedAt>receivedAt)return failure("INVALID_CLOCK");
  if(receivedAt-reply.fetchedAt>=MAX_SNAPSHOT_AGE_MS)return failure("STALE_SNAPSHOT");
  const normalized=normalizeFeed(source,reply.body,reply.fetchedAt);
  return normalized.ok?{...normalized,mode:"PUBLIC_READ_ONLY",evaluatedAt:receivedAt}:normalized;
}
