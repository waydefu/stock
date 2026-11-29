import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
import {posix} from "node:path";
import {WEB_ASSETS} from "../scripts/stage-web.js";

// Separate backend inventory; never import intelligence from the frontend or market fixture.
const graph={
  "server/intelligence/xml.js":[],
  "server/intelligence/contract.js":["./xml.js"],
  "server/intelligence/application.js":["./contract.js"],
  "server/intelligence/public-feeds.js":["./contract.js","./xml.js"]
};
function check(path,source){
  assert.doesNotMatch(source,/\b(?:import\s*\(|require\s*\(|eval\s*\(|new\s+Function\b|process\.env|localStorage|document\b|window\b|globalThis\b|XMLHttpRequest\b|WebSocket\b)/);
  const imports=[];
  for(const line of source.split("\n")){
    if(/^\s*import\b/.test(line)||/^\s*export\b.*\bfrom\s*['"]/.test(line)){
      const match=line.match(/^\s*import\s+[^'";]+?\s+from\s+["'](\.[^"']+)["'];?\s*$/);
      assert.ok(match,"Unsupported import syntax: "+path);
      imports.push(match[1]);
    }
  }
  assert.deepEqual(imports,graph[path]);
  // Even the adapter uses an injected transport; no implicit host access.
  assert.doesNotMatch(source,/\b(?:fetch|Date\.now|setInterval)\s*\(/);
  if(path!=="server/intelligence/public-feeds.js")assert.doesNotMatch(source,/\b(?:setTimeout|clearTimeout)\s*\(/);
}
test("intelligence boundary inventory, pure rules, and delivery isolation",()=>{
  const files=readdirSync("server/intelligence",{recursive:true,withFileTypes:true}).filter(e=>e.isFile()&&e.name.endsWith(".js")).map(e=>posix.join(e.parentPath.replaceAll("\\","/"),e.name)).sort();
  assert.deepEqual(files,Object.keys(graph).sort());
  for(const path of files)check(path,readFileSync(path,"utf8"));
  assert.ok(WEB_ASSETS.every(p=>!p.startsWith("server/")));
});
test("event contract rejects host I/O and adapter dependency",()=>{
  for(const source of ["fetch('x')","Date.now()","setTimeout(() => {}, 1)","process.env.SECRET","import {createPublicIntelligence} from './public-feeds.js';","eval('true')"])assert.throws(()=>check("server/intelligence/contract.js",source));
});
