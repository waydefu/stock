// Fixed, offline research comparison. Integer quote units; no order or account simulation.
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const exact=(o,keys)=>o!==null&&typeof o==="object"&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const token=v=>typeof v==="string"&&v.length<=96&&/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(v);
const reject=code=>({ok:false,code,executionAllowed:false});
const BPS=10000n;
const ceil=(n,d)=>(n+d-1n)/d;
const models=["CASH","BUY_HOLD","FIXED_TREND","EVENT_TREND"];
// Signals are decided at t-1, filled at t, marked at t+1. All parameters fixed ex ante.
function fold(bars,events,start,end,strategy,costBps){
  let equity=1000000n,peak=equity,maxDrawdown=0n,fees=0n,trades=0,invested=false;
  function charge(){
    const fee=ceil(equity*BigInt(costBps),BPS);
    equity-=fee;fees+=fee;trades++;
  }
  function mark(){
    if(equity>peak)peak=equity;
    const draw=ceil((peak-equity)*BPS,peak);
    if(draw>maxDrawdown)maxDrawdown=draw;
  }
  for(let i=start;i<end;i++){
    const previous=bars[i-1],prior=bars[i-2],current=bars[i],next=bars[i+1];
    const trend=previous.price>prior.price;
    const event=events.some(e=>e.observedAt<=previous.at&&e.expiresAt>previous.at);
    const want=strategy==="BUY_HOLD"||strategy==="FIXED_TREND"&&trend||strategy==="EVENT_TREND"&&trend&&event;
    if(want!==invested){charge();invested=want;mark();}
    if(invested){equity=equity*BigInt(next.price)/BigInt(current.price);mark();}
  }
  if(invested){charge();mark();}
  return {strategy,costBps,initialUnits:"1000000",finalUnits:String(equity),returnBps:String((equity-1000000n)*BPS/1000000n),maxDrawdownBps:String(maxDrawdown),feeUnits:String(fees),trades};
}
export function compareOffline(input){
  if(!exact(input,["mode","dataVersion","hypothesisVersion","bars","events"])||input.mode!=="OFFLINE_FIXTURE"||!token(input.dataVersion)||input.hypothesisVersion!=="fixed-trend-v1"||
    !Array.isArray(input.bars)||input.bars.length<13||input.bars.length>1000||!Array.isArray(input.events)||input.events.length>256)return reject("INVALID_DATASET");
  const bars=input.bars;
  for(let i=0;i<bars.length;i++){
    const b=bars[i];
    if(!exact(b,["at","price","observedAt"])||!integer(b.at)||!integer(b.price)||b.price<1||b.price>1000000000||b.observedAt!==b.at||
      (i&&b.at-bars[i-1].at!==60000))return reject("INVALID_BAR");
  }
  const seen=new Set();
  for(const e of input.events){
    if(!exact(e,["id","observedAt","expiresAt"])||!token(e.id)||seen.has(e.id)||!integer(e.observedAt)||!integer(e.expiresAt)||e.expiresAt<=e.observedAt)return reject("INVALID_EVENT");
    seen.add(e.id);
  }
  const folds=[];
  // Four warm-up bars; non-overlapping four-interval tests. No optimization or fitted parameters.
  for(let start=4;start+4<bars.length;start+=4){
    const end=start+4;
    const results=[];
    for(const cost of [0,10,30])for(const model of models)results.push(fold(bars,input.events,start,end,model,cost));
    folds.push({warmupStart:bars[0].at,decisionCutoff:bars[start-1].at,testStart:bars[start].at,testEnd:bars[end].at,results});
  }
  return {ok:true,mode:"OFFLINE_FIXTURE",dataVersion:input.dataVersion,hypothesisVersion:input.hypothesisVersion,folds,unusedTailIntervals:bars.length-1-4-folds.length*4,executionAllowed:false,promotionAllowed:false};
}
