import {parseXml,MAX_XML_BYTES} from "./xml.js";

// Source identity is repository-owned. Remote documents cannot register sources or choose URLs.
export const FEEDS=Object.freeze({
  FED_MONETARY:Object.freeze({url:"https://www.federalreserve.gov/feeds/press_monetary.xml",kind:"CENTRAL_BANK_MONETARY_POLICY",format:"RSS"}),
  BLS_CPI:Object.freeze({url:"https://www.bls.gov/feed/cpi.rss",kind:"ECONOMIC_RELEASE_CPI",format:"ATOM",atomId:"bls.gov:feed:cpi",release:"cpi"}),
  BLS_EMPLOYMENT:Object.freeze({url:"https://www.bls.gov/feed/empsit.rss",kind:"ECONOMIC_RELEASE_EMPLOYMENT",format:"ATOM",atomId:"bls.gov:feed:empsit",release:"empsit"}),
  SEC_PRESS_RELEASES:Object.freeze({url:"https://www.sec.gov/news/pressreleases.rss",kind:"REGULATORY_PRESS_RELEASE",format:"RSS"})
});
export const MAX_EVENT_AGE_MS=24*60*60*1000;
export const MAX_SNAPSHOT_AGE_MS=60*1000;
export const MAX_EVENTS=100;
export const validSource=source=>typeof source==="string"&&Object.hasOwn(FEEDS,source);
export const validTimestamp=value=>Number.isSafeInteger(value)&&value>=0&&value<=8640000000000000;
export const failure=(code,retryAfterMs=null)=>({ok:false,code,retryAfterMs});
const dangerousText=/[\p{Cc}\p{Cf}<>]|\[(?:SYSTEM|ASSISTANT|DEVELOPER|INST)\]|(?:ignore|disregard|override)\s+(?:(?:all|the)\s+)?(?:previous|prior|above|system|developer)\s+(?:instructions?|prompts?)|(?:system|developer)\s+(?:prompt|message)\s*:/iu;
const cleanText=(value,max)=>typeof value==="string"&&value.length>0&&value.length<=max&&value===value.trim()&&!dangerousText.test(value);
const exactKeys=(value,keys)=>value!==null&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const fail=code=>{throw new TypeError(code)};
function one(parent,name){
  const nodes=parent.children.filter(n=>n.name===name);
  if(nodes.length!==1)fail("INVALID_FEED");
  return nodes[0];
}
function rejectNamespaceOverrides(node){
  for(const child of node.children){
    if(Object.keys(child.attrs).some(k=>k==="xmlns"||k.startsWith("xmlns:")||k==="xml:base"))fail("INVALID_FEED");
    rejectNamespaceOverrides(child);
  }
}
function content(node){
  if(node.children.length)fail("INVALID_FEED");
  return node.text.trim();
}
// Explicit UTC RSS or ISO offset Atom timestamps. Reject calendar normalization and ambiguity.
function rssTime(value){
  if(!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) 20\d{2} \d{2}:\d{2}:\d{2} GMT$/.test(value))fail("INVALID_EVENT_TIME");
  const timestamp=Date.parse(value),canonical=value.replace(/^(\w{3}, )(\d) /,(_,prefix,day)=>prefix+"0"+day+" ");
  if(!validTimestamp(timestamp)||new Date(timestamp).toUTCString()!==canonical)fail("INVALID_EVENT_TIME");
  return timestamp;
}
// The SEC feed supplies explicit numeric Eastern offsets; never infer the local timezone.
function secTime(value){
  const match=value.match(/^(.*) -(04|05)00$/);
  if(!match)fail("INVALID_EVENT_TIME");
  const timestamp=rssTime(match[1]+" GMT")+Number(match[2])*60*60*1000;
  if(!validTimestamp(timestamp))fail("INVALID_EVENT_TIME");
  return timestamp;
}
function atomTime(value){
  const m=value.match(/^(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/);
  if(!m)fail("INVALID_EVENT_TIME");
  const local=Date.parse(m[1]+"."+(m[2]??"").padEnd(3,"0")+"Z");
  let offset=0;
  if(m[3]!=="Z"){
    const hours=Number(m[3].slice(1,3)),minutes=Number(m[3].slice(4));
    if(hours>14||minutes>59||hours===14&&minutes!==0||m[3]==="-00:00")fail("INVALID_EVENT_TIME");
    offset=(m[3][0]==="-"?-1:1)*(hours*60+minutes)*60000;
  }
  const timestamp=local-offset;
  if(!validTimestamp(local)||!validTimestamp(timestamp)||new Date(local).toISOString().slice(0,19)!==m[1])fail("INVALID_EVENT_TIME");
  return timestamp;
}
const secRelease=value=>/^https:\/\/www\.sec\.gov\/newsroom\/press-releases\/(20\d{2}-[1-9]\d{0,4})-[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(value)?.[1];
function validLink(source,value){
  if(typeof value!=="string")return false;
  if(source==="FED_MONETARY")return /^https:\/\/www\.federalreserve\.gov\/newsevents\/pressreleases\/monetary20\d{6}[a-z]\.htm$/.test(value);
  if(source==="SEC_PRESS_RELEASES")return value.length<=512&&Boolean(secRelease(value));
  const release=FEEDS[source].release;
  return new RegExp("^https://www\\.bls\\.gov/news\\.release/archives/"+release+"_\\d{4}20\\d{2}\\.htm$").test(value);
}
function event(source,link,title,excerpt,publishedAt,sourceVersionAt,fetchedAt){
  if(!validLink(source,link))fail("INVALID_SOURCE_LINK");
  if(!cleanText(title,512)||excerpt!==null&&!cleanText(excerpt,2048))fail("UNTRUSTED_TEXT");
  if(!validTimestamp(publishedAt)||!validTimestamp(sourceVersionAt)||publishedAt>sourceVersionAt||sourceVersionAt>fetchedAt||!validTimestamp(sourceVersionAt+MAX_EVENT_AGE_MS))fail("INVALID_EVENT_TIME");
  return {schemaVersion:1,id:source+":"+(source==="SEC_PRESS_RELEASES"?secRelease(link):link.slice(link.lastIndexOf("/")+1)),source,sourceUrl:FEEDS[source].url,kind:FEEDS[source].kind,link,title,excerpt,publishedAt,sourceVersionAt,expiresAt:sourceVersionAt+MAX_EVENT_AGE_MS,sourceTrust:"OFFICIAL_PUBLISHER",contentTrust:"UNTRUSTED_DATA",actual:null,expectation:null,surprise:null};
}
// Compare only normalized source fields (not fetch time or freshness) to recognize revisions.
export function equalEvent(a,b){return a.id===b.id&&a.link===b.link&&a.title===b.title&&a.excerpt===b.excerpt&&a.publishedAt===b.publishedAt&&a.sourceVersionAt===b.sourceVersionAt}
export function normalizeFeed(source,body,fetchedAt){
  if(!validSource(source))return failure("UNSUPPORTED_SOURCE");
  if(!validTimestamp(fetchedAt))return failure("INVALID_CLOCK");
  if(typeof body!=="string")return failure("INVALID_RESPONSE");
  if(new TextEncoder().encode(body).byteLength>MAX_XML_BYTES)return failure("RESPONSE_TOO_LARGE");
  try{
    const root=parseXml(body),config=FEEDS[source],sec=source==="SEC_PRESS_RELEASES";
    rejectNamespaceOverrides(root);
    let entries;
    if(config.format==="RSS"){
      if(root.name!=="rss"||root.attrs.version!=="2.0")fail("INVALID_FEED");
      if(sec){
        if(Object.keys(root.attrs).length!==3||root.attrs["xmlns:dc"]!=="http://purl.org/dc/elements/1.1/"||root.attrs["xml:base"]!=="https://www.sec.gov/")fail("INVALID_FEED");
      }else if(Object.keys(root.attrs).length!==1)fail("INVALID_FEED");
      const channel=one(root,"channel");
      if(sec&&(content(one(channel,"title"))!=="Press Releases"||content(one(channel,"link"))!=="https://www.sec.gov/"))fail("INVALID_FEED");
      entries=channel.children.filter(n=>n.name==="item");
    }else{
      if(root.name!=="feed"||root.attrs.xmlns!=="http://www.w3.org/2005/Atom"||Object.keys(root.attrs).length!==1||content(one(root,"id"))!==config.atomId)fail("INVALID_FEED");
      entries=root.children.filter(n=>n.name==="entry");
    }
    if(entries.length<1||entries.length>MAX_EVENTS)fail("INVALID_EVENT_COUNT");
    const unique=new Map(),guidToId=new Map(),idToGuid=new Map();
    for(const item of entries){
      const title=content(one(item,"title"));
      let link,excerpt=null,publishedAt,sourceVersionAt;
      if(config.format==="RSS"){
        link=content(one(item,"link"));
        const guidNode=one(item,"guid"),guid=content(guidNode);
        if(sec){
          if(Object.keys(guidNode.attrs).length!==1||guidNode.attrs.isPermaLink!=="false"||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(guid))fail("INVALID_FEED");
          // Press-release number is stable across URL slug edits; UUID pairing is checked
          // within this feed to reject ambiguous publisher identifiers.
          if(!validLink(source,link))fail("INVALID_SOURCE_LINK");
          const id=secRelease(link);
          if(guidToId.has(guid)&&guidToId.get(guid)!==id||idToGuid.has(id)&&idToGuid.get(id)!==guid)fail("CONFLICTING_EVENT");
          guidToId.set(guid,id);idToGuid.set(id,guid);
        }else if(guid!==link||content(one(item,"category"))!=="Monetary Policy")fail("INVALID_FEED");
        // The RSS description may contain HTML or arbitrary text. Never retain it.
        publishedAt=(sec?secTime:rssTime)(content(one(item,"pubDate")));
        sourceVersionAt=publishedAt;
      }else{
        const linkNode=one(item,"link");
        if(linkNode.children.length||linkNode.text.trim()||linkNode.attrs.rel&&linkNode.attrs.rel!=="alternate"||content(one(item,"category"))!=="News Release")fail("INVALID_FEED");
        link=linkNode.attrs.href;
        const id=content(one(item,"id"));
        if(!new RegExp("^"+config.release+"-20\\d{2}_\\d{2}_\\d{2}__\\d{2}_\\d{2}_\\d{2}$").test(id))fail("INVALID_FEED");
        excerpt=content(one(item,"content"));
        publishedAt=atomTime(content(one(item,"published")));
        sourceVersionAt=atomTime(content(one(item,"updated")));
      }
      const normalized=event(source,link,title,excerpt,publishedAt,sourceVersionAt,fetchedAt);
      const previous=unique.get(normalized.id);
      if(previous&&!equalEvent(previous,normalized))fail("CONFLICTING_EVENT");
      unique.set(normalized.id,normalized);
    }
    return {ok:true,snapshot:{schemaVersion:1,source,sourceUrl:config.url,fetchedAt,events:[...unique.values()]}};
  }catch(error){
    return failure(["INVALID_XML","INVALID_FEED","INVALID_EVENT_COUNT","INVALID_EVENT_TIME","INVALID_SOURCE_LINK","UNTRUSTED_TEXT","CONFLICTING_EVENT"].includes(error?.message)?error.message:"INVALID_FEED");
  }
}
const snapshotKeys=["schemaVersion","source","sourceUrl","fetchedAt","events"];
const eventKeys=["schemaVersion","id","source","sourceUrl","kind","link","title","excerpt","publishedAt","sourceVersionAt","expiresAt","sourceTrust","contentTrust","actual","expectation","surprise"];
// Rehydrate and revalidate saved evidence; do not trust caller-supplied computed policy fields.
export function validateSnapshot(value){
  try{
    if(!exactKeys(value,snapshotKeys)||value.schemaVersion!==1||!validSource(value.source)||!validTimestamp(value.fetchedAt)||value.sourceUrl!==FEEDS[value.source].url||!Array.isArray(value.events)||value.events.length<1||value.events.length>MAX_EVENTS)fail("INVALID_SNAPSHOT");
    const seen=new Set(),events=[];
    for(const raw of value.events){
      if(!exactKeys(raw,eventKeys))fail("INVALID_SNAPSHOT");
      const normalized=event(value.source,raw.link,raw.title,raw.excerpt,raw.publishedAt,raw.sourceVersionAt,value.fetchedAt);
      const rss=FEEDS[value.source].format==="RSS";
      if(eventKeys.some(k=>raw[k]!==normalized[k])||seen.has(raw.id)||rss&&(raw.excerpt!==null||raw.sourceVersionAt!==raw.publishedAt)||!rss&&raw.excerpt===null)fail("INVALID_SNAPSHOT");
      seen.add(raw.id);events.push(normalized);
    }
    return {ok:true,snapshot:{schemaVersion:1,source:value.source,sourceUrl:FEEDS[value.source].url,fetchedAt:value.fetchedAt,events}};
  }catch{return failure("INVALID_SNAPSHOT")}
}
