export function getPrice(bar,field="close"){
  if(!bar)return null;
  const spotKey=`spot_${field}`;
  const perpKey=`perp_${field}`;
  const v=bar[spotKey];
  if(Number.isFinite(v)&&v>0)return v;
  const p=bar[perpKey];
  if(Number.isFinite(p)&&p>0)return p;
  return null;
}

export function extractSeries(bars,field="close"){
  const out=[];
  for(const b of bars||[]){
    const v=getPrice(b,field);
    if(v!==null)out.push(v);
  }
  return out;
}

export function computeEma(values,period){
  if(!Array.isArray(values)||values.length<period||period<=0)return null;
  const k=2/(period+1);
  let ema=0;
  for(let i=0;i<period;i++)ema+=values[i];
  ema/=period;
  for(let i=period;i<values.length;i++){
    ema=values[i]*k+ema*(1-k);
  }
  return ema;
}

export function computeAtr(bars,period=14){
  if(!Array.isArray(bars)||bars.length<period+1)return null;
  const trs=[];
  for(let i=bars.length-period;i<bars.length;i++){
    const curr=bars[i];
    const prev=bars[i-1];
    const h=getPrice(curr,"high");
    const l=getPrice(curr,"low");
    const pc=getPrice(prev,"close");
    if(h===null||l===null||pc===null)return null;
    const tr=Math.max(h-l,Math.abs(h-pc),Math.abs(l-pc));
    trs.push(tr);
  }
  return trs.reduce((a,b)=>a+b,0)/period;
}

export function computeDonchian(bars,lookback){
  if(!Array.isArray(bars)||bars.length<lookback+1)return null;
  // Exclude current bar (bars.length - 1) so breakout check is strictly against prior N bars.
  const start=bars.length-1-lookback;
  const end=bars.length-1;
  let high=-Infinity;
  let low=Infinity;
  for(let i=start;i<end;i++){
    const h=getPrice(bars[i],"high");
    const l=getPrice(bars[i],"low");
    if(h===null||l===null)return null;
    if(h>high)high=h;
    if(l<low)low=l;
  }
  return {high,low};
}

export function computeRealizedVol(closes,window=20){
  if(!Array.isArray(closes)||closes.length<window+1)return null;
  const returns=[];
  for(let i=closes.length-window;i<closes.length;i++){
    const prev=closes[i-1];
    const curr=closes[i];
    if(!(prev>0&&curr>0))return null;
    returns.push(curr/prev-1);
  }
  const mean=returns.reduce((a,b)=>a+b,0)/returns.length;
  const variance=returns.reduce((acc,r)=>acc+(r-mean)*(r-mean),0)/(returns.length-1);
  return Math.sqrt(variance);
}

export function computeZScore(values,window=30,minSamples=10){
  if(!Array.isArray(values)||values.length===0)return null;
  const current=values[values.length-1];
  if(typeof current!=="number"||!Number.isFinite(current))return null;
  const slice=values.slice(-window).filter(v=>typeof v==="number"&&Number.isFinite(v));
  if(slice.length<minSamples)return null;
  const mean=slice.reduce((a,b)=>a+b,0)/slice.length;
  const variance=slice.reduce((acc,v)=>acc+(v-mean)*(v-mean),0)/(slice.length-1);
  const std=Math.sqrt(variance);
  if(!(std>0))return null;
  return (current-mean)/std;
}
