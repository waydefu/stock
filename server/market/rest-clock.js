// Per-operation dual-clock guard for bounded, public REST evidence.
// The wall clock is never allowed to advance freshness/closure faster than the
// monotonic projection, or to extend expiry by lagging that projection.
import {validTimestamp,checkClock,failure} from "./contract.js";

const MAX_DRIFT_MS=100;
const MAX_RTT_MS=2000;
const validSteady=value=>Number.isFinite(value)&&value>=0&&value<=Number.MAX_SAFE_INTEGER;

export function createRestClock({now,monotonicNow}={}){
  if(typeof now!=="function"||typeof monotonicNow!=="function")return null;
  let anchor=null,previous=null,invalid=false;
  function sample(){
    if(invalid)return null;
    try{
      const wall=now(),steady=monotonicNow();
      if(validTimestamp(wall)&&validSteady(steady)&&
        (!previous||(wall>=previous.wall&&steady>=previous.steady))){
        if(!anchor)anchor={wall,steady};
        const elapsed=steady-anchor.steady;
        if(Math.abs((wall-anchor.wall)-elapsed)<=MAX_DRIFT_MS){
          // Round elapsed before adding to the epoch to avoid losing fractional
          // monotonic precision next to a much larger wall-clock timestamp.
          const lower=Math.min(wall,anchor.wall+Math.floor(elapsed));
          const upper=Math.max(wall,anchor.wall+Math.ceil(elapsed));
          if(validTimestamp(lower)&&validTimestamp(upper)){
            previous=Object.freeze({wall,steady,lower,upper});
            return previous;
          }
        }
      }
    }catch{/* injected clock failure */}
    invalid=true;return null;
  }
  return {sample};
}

const validSample=s=>s&&validTimestamp(s.wall)&&validSteady(s.steady)&&
  validTimestamp(s.lower)&&validTimestamp(s.upper)&&s.lower<=s.wall&&s.wall<=s.upper;

export function checkRestClock(serverTime,start,end){
  if(!validTimestamp(serverTime)||!validSample(start)||!validSample(end)||
    end.wall<start.wall||end.steady<start.steady||end.lower<start.lower||end.upper<start.upper)return failure("INVALID_CLOCK");
  if(end.steady-start.steady>MAX_RTT_MS)return failure("CLOCK_UNCERTAIN");
  return checkClock(serverTime,start.lower,end.upper);
}
