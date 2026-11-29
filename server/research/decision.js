// Offline research candidate. No live market evidence or execution authority.
const token=v=>typeof v==="string"&&v.length<=96&&/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(v);
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const exact=(o,keys)=>o!==null&&typeof o==="object"&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const choices=new Set(["HOLD","LONG_HYPOTHESIS","EXIT_HYPOTHESIS"]);
const hypotheses=new Set(["NO_EDGE","MOMENTUM","REGULATORY_EVENT","MACRO_EVENT"]);
const risks=new Set(["COST","VOLATILITY","CONFLICTING_EVIDENCE","NO_EVIDENCE"]);
const invalidators=new Set(["PRICE_REVERSAL","EVENT_CORRECTION","EXPIRY"]);
const evidenceKeys=["id","version","source","observedAt","eventAt","expiresAt","kind"];
const inputKeys=["eventId","dataVersion","evaluatedAt","mode","evidence"];
const outputKeys=["direction","hypothesis","support","counter","risk","invalidator","validUntil"];
const sources=new Set(["FIXTURE_MARKET","FIXTURE_EVENT"]);
function list(v,max,predicate){return Array.isArray(v)&&v.length<=max&&[...v].every(predicate)&&new Set(v).size===v.length;}
function inputValid(x){
  if(!exact(x,inputKeys)||x.mode!=="OFFLINE_FIXTURE"||!token(x.eventId)||!token(x.dataVersion)||!integer(x.evaluatedAt)||!Array.isArray(x.evidence)||x.evidence.length>32)return false;
  const seen=new Set();
  for(const e of x.evidence){
    if(!exact(e,evidenceKeys)||!token(e.id)||!token(e.version)||!sources.has(e.source)||!["MARKET","EVENT"].includes(e.kind)||e.source!=="FIXTURE_"+e.kind||
      !integer(e.observedAt)||!integer(e.eventAt)||!integer(e.expiresAt)||e.eventAt>e.observedAt||e.observedAt>x.evaluatedAt||e.expiresAt<=x.evaluatedAt||seen.has(e.id))return false;
    seen.add(e.id);
  }
  return true;
}
const hold=(reason)=>Object.freeze({schemaVersion:1,mode:"OFFLINE_FIXTURE",direction:"HOLD",reason,executionAllowed:false});
export function validateProposal(input,proposal,modelVersion){
  if(!inputValid(input)||!token(modelVersion))return hold("INVALID_EVIDENCE");
  if(input.evidence.length===0)return hold("NO_EVIDENCE");
  const ids=new Set(input.evidence.map(e=>e.id));
  if(!exact(proposal,outputKeys)||!choices.has(proposal.direction)||!hypotheses.has(proposal.hypothesis)||
    !list(proposal.support,8,x=>ids.has(x))||!list(proposal.counter,8,x=>ids.has(x))||
    !list(proposal.risk,4,x=>risks.has(x))||!list(proposal.invalidator,3,x=>invalidators.has(x))||
    !integer(proposal.validUntil)||proposal.validUntil<=input.evaluatedAt||proposal.validUntil-input.evaluatedAt>60000||
    [...proposal.support,...proposal.counter].some(id=>input.evidence.find(e=>e.id===id).expiresAt<proposal.validUntil)||
    proposal.support.some(id=>proposal.counter.includes(id)))return hold("INVALID_PROPOSAL");
  if(proposal.direction!=="HOLD"&&(!proposal.support.length||!proposal.counter.length||!proposal.risk.length||!proposal.invalidator.length||proposal.hypothesis==="NO_EDGE"))return hold("INSUFFICIENT_COUNTEREVIDENCE");
  return Object.freeze({schemaVersion:1,mode:"OFFLINE_FIXTURE",eventId:input.eventId,dataVersion:input.dataVersion,modelVersion,evaluatedAt:input.evaluatedAt,
    evidence:Object.freeze(input.evidence.map(e=>Object.freeze({...e}))),...proposal,
    support:Object.freeze([...proposal.support]),counter:Object.freeze([...proposal.counter]),risk:Object.freeze([...proposal.risk]),invalidator:Object.freeze([...proposal.invalidator]),executionAllowed:false});
}
// A bounded, replaceable model port; no provider, network, secret, tool or order capability.
export function createResearchSession({model,modelVersion,now,monotonicNow,timeoutMs=1000}={}){
  if(typeof model!=="function"||!token(modelVersion)||typeof now!=="function"||typeof monotonicNow!=="function"||!integer(timeoutMs)||timeoutMs<1||timeoutMs>5000)throw new TypeError("Invalid research port");
  let busy=false,disabled=false,calls=0,usedTokens=0,lastCall=-Infinity,lastWall=-1,lastMono=-1;
  const journal=[],seen=new Set();
  function stamp(){
    const wall=now(),mono=monotonicNow();
    if(!integer(wall)||!Number.isFinite(mono)||mono<0||wall<lastWall||mono<lastMono||
      (lastWall>=0&&Math.abs((wall-lastWall)-(mono-lastMono))>100))return null;
    lastWall=wall;lastMono=mono;return {wall,mono};
  }
  function record(input,result,usage=0){
    if(journal.length>=128){disabled=true;return hold("JOURNAL_FULL");}
    journal.push(Object.freeze({index:journal.length,eventId:token(input?.eventId)?input.eventId:null,evaluatedAt:integer(input?.evaluatedAt)?input.evaluatedAt:null,result,usage}));
    return result;
  }
  async function research(input){
    if(journal.length>=128)return hold("JOURNAL_FULL");
    if(busy)return record(input,hold("BUSY"));
    if(disabled)return record(input,hold("SESSION_DISABLED"));
    if(!inputValid(input))return record(input,hold("INVALID_EVIDENCE"));
    if(!input.evidence.length)return record(input,hold("NO_EVIDENCE"));
    if(seen.has(input.eventId))return record(input,hold("DUPLICATE_EVENT"));
    let started;
    try{started=stamp()}catch{started=null}
    if(!started||input.evaluatedAt>started.wall||started.wall-input.evaluatedAt>1000||input.evidence.some(e=>e.expiresAt<=started.wall)){disabled=true;return record(input,hold("INVALID_CLOCK"));}
    if(calls>=3||usedTokens+512>1536||started.mono-lastCall<1000)return record(input,hold("BUDGET_OR_FREQUENCY"));
    const safe=Object.freeze({...input,evidence:Object.freeze(input.evidence.map(e=>Object.freeze({...e})))});
    seen.add(safe.eventId);calls++;lastCall=started.mono;busy=true;
    const controller=new AbortController();
    let timer,reply;
    try{
      const deadline=new Promise(resolve=>{timer=setTimeout(()=>{controller.abort();resolve(null)},timeoutMs)});
      const pending=Promise.resolve().then(()=>model(safe,{signal:controller.signal,maxTokens:512})).catch(()=>null);
      reply=await Promise.race([pending,deadline]);
      let ended;try{ended=stamp()}catch{ended=null}
      if(!ended||ended.mono-started.mono>=timeoutMs||controller.signal.aborted||!reply){
        controller.abort();disabled=true;usedTokens+=512;return record(safe,hold("MODEL_UNAVAILABLE"),512);
      }
      if(!exact(reply,["proposal","tokens"])||!integer(reply.tokens)||reply.tokens>512){
        disabled=true;usedTokens+=512;return record(safe,hold("INVALID_USAGE"),512);
      }
      usedTokens+=reply.tokens;
      const result=validateProposal(safe,reply.proposal,modelVersion);
      if(result.validUntil!==undefined&&(result.validUntil<=ended.wall||safe.evidence.some(e=>e.expiresAt<=ended.wall)))return record(safe,hold("EXPIRED_RESULT"),reply.tokens);
      return record(safe,result,reply.tokens);
    }catch{controller.abort();disabled=true;usedTokens+=512;return record(safe,hold("MODEL_UNAVAILABLE"),512);}
    finally{clearTimeout(timer);busy=false;}
  }
  return Object.freeze({research,replay:()=>Object.freeze([...journal]),usage:()=>Object.freeze({calls,reportedOrReservedTokens:usedTokens,disabled,executionAllowed:false})});
}
