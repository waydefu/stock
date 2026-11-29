// Deliberately limited, bounded XML reader for official RSS/Atom feeds. No external entities,
// URI traversal, stylesheets, DTD or markup execution. Unsupported/malformed input fails closed.
export const MAX_XML_BYTES=256*1024;
const MAX_NODES=10000,MAX_DEPTH=16;
const names=/^[A-Za-z_][A-Za-z0-9_.:-]*/;
const invalidChars=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
function reject(){throw new TypeError("INVALID_XML")}
function decode(text){
  if(/&(?!amp;|lt;|gt;|quot;|apos;|#(?:[0-9]{1,7}|x[0-9a-fA-F]{1,6});)/.test(text))reject();
  return text.replace(/&(amp|lt|gt|quot|apos|#(?:[0-9]{1,7}|x[0-9a-fA-F]{1,6}));/g,(_,entity)=>{
    if(entity==="amp")return "&";
    if(entity==="lt")return "<";
    if(entity==="gt")return ">";
    if(entity==="quot")return '"';
    if(entity==="apos")return "'";
    const cp=entity[1]==="x"?parseInt(entity.slice(2),16):Number(entity.slice(1));
    if(cp>0x10ffff||cp>=0xd800&&cp<=0xdfff||cp===0xfffe||cp===0xffff)reject();
    const c=String.fromCodePoint(cp);
    if(invalidChars.test(c))reject();
    return c;
  });
}
function parseTag(tag){
  let s=tag.trimEnd(),selfClosing=s.endsWith("/");
  if(selfClosing)s=s.slice(0,-1).trimEnd();
  const name=s.match(names)?.[0];
  if(!name)reject();
  s=s.slice(name.length);
  const attrs=Object.create(null);
  while(s){
    if(!/^\s/.test(s))reject();
    s=s.trimStart();if(!s)break;
    const m=s.match(/^([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/);
    if(!m||Object.hasOwn(attrs,m[1]))reject();
    attrs[m[1]]=decode(m[2]??m[3]);
    s=s.slice(m[0].length);
  }
  return {node:{name,attrs,text:"",children:[]},selfClosing};
}
export function parseXml(input){
  if(typeof input!=="string"||new TextEncoder().encode(input).byteLength>MAX_XML_BYTES||invalidChars.test(input))reject();
  let xml=input.replace(/^\ufeff/,"").trim(),pos=0,nodes=0,root=null;
  const decl=xml.match(/^<\?xml\s+version\s*=\s*(['"])1\.0\1(?:\s+encoding\s*=\s*(['"])utf-8\2)?(?:\s+standalone\s*=\s*(['"])(?:yes|no)\3)?\s*\?>/i);
  if(decl)pos=decl[0].length;
  const stack=[];
  while(pos<xml.length){
    if(xml.startsWith("<!--",pos)){
      const end=xml.indexOf("-->",pos+4);
      if(end<0||xml.slice(pos+4,end).includes("--"))reject();
      pos=end+3;continue;
    }
    if(xml.startsWith("<![CDATA[",pos)){
      const end=xml.indexOf("]]>",pos+9);
      if(end<0||!stack.length)reject();
      stack.at(-1).text+=xml.slice(pos+9,end);
      pos=end+3;continue;
    }
    if(xml.startsWith("</",pos)){
      const close=xml.slice(pos).match(/^<\/([A-Za-z_][A-Za-z0-9_.:-]*)\s*>/);
      if(!close||stack.pop()?.name!==close[1])reject();
      pos+=close[0].length;continue;
    }
    if(xml[pos]==="<"){
      if(xml.startsWith("<!",pos)||xml.startsWith("<?",pos))reject();
      // Quoted attribute values may contain >; only close an unquoted tag.
      const start=xml.slice(pos).match(/^<((?:[^<>"']|"[^"]*"|'[^']*')+)>/);
      if(!start)reject();
      const {node,selfClosing}=parseTag(start[1]);
      if(++nodes>MAX_NODES||stack.length>=MAX_DEPTH)reject();
      if(stack.length)stack.at(-1).children.push(node);
      else {if(root)reject();root=node;}
      if(!selfClosing)stack.push(node);
      pos+=start[0].length;continue;
    }
    let end=xml.indexOf("<",pos);
    if(end<0)end=xml.length;
    const chunk=xml.slice(pos,end);
    if(chunk.includes("]]>"))reject();
    if(stack.length)stack.at(-1).text+=decode(chunk);
    else if(chunk.trim())reject();
    pos=end;
  }
  if(!root||stack.length)reject();
  return root;
}
