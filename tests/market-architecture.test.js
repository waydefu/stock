import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync,readdirSync,existsSync} from "node:fs";
import {posix} from "node:path";
import {WEB_ASSETS} from "../scripts/stage-web.js";
const graph={"server/market/contract.js":[],"server/market/application.js":["./contract.js","./rest-clock.js"],"server/market/binance-rest.js":["./contract.js","./klines.js","./rest-clock.js"],"server/market/klines.js":["./contract.js","./rest-clock.js"],"server/market/rest-clock.js":["./contract.js"],"server/market/history-range.js":["./contract.js","./klines.js","./rest-clock.js"],"server/market/exchange-rules.js":["./contract.js"],"server/market/binance-stream.js":["./contract.js"]};
function check(path,source){
  assert.doesNotMatch(source,/\b(?:import\s*\(|require\s*\(|eval\s*\(|new\s+Function\b|process\.env|localStorage|document\b|window\b|globalThis\b)/);
  const imports=[];
  for(const line of source.split("\n")){
    if(/^\s*import\b/.test(line)||/^\s*export\b.*\bfrom\s*['"]/.test(line)){
      const m=line.match(/^\s*import\s+[^'";]+?\s+from\s+["'](\.[^"']+)["'];?\s*$/);
      assert.ok(m,"Unsupported import syntax: "+path);imports.push(m[1]);
    }
  }
  assert.deepEqual(imports,graph[path]);
  if(path!=="server/market/binance-rest.js")assert.doesNotMatch(source,/\b(?:fetch|WebSocket|XMLHttpRequest|Date\.now)\s*\(/);
}
test("market boundary inventory, imports, and frontend isolation",()=>{
  const files=readdirSync("server/market",{recursive:true,withFileTypes:true}).filter(e=>e.isFile()&&e.name.endsWith(".js")).map(e=>posix.join(e.parentPath.replaceAll("\\","/"),e.name)).sort();
  assert.deepEqual(files,Object.keys(graph).sort());
  for(const p of files)check(p,readFileSync(p,"utf8"));
  assert.ok(WEB_ASSETS.every(p=>!p.startsWith("server/")));
  assert.ok(readdirSync("server",{withFileTypes:true}).every(e=>e.isDirectory()&&["market","intelligence"].includes(e.name)),"Unregistered backend boundary");
  if(existsSync("server/intelligence"))assert.ok(existsSync("tests/intelligence-architecture.test.js"),"Missing intelligence inventory test");
});
test("market contract rejects host I/O and adapter dependency",()=>{
  for(const source of ["fetch('x')","Date.now()","process.env.SECRET","import {createBinanceRest} from './binance-rest.js';"])assert.throws(()=>check("server/market/contract.js",source));
});
