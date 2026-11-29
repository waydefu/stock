import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
import {WEB_ASSETS} from "../scripts/stage-web.js";
test("research backend inventory has no imports, network, execution or frontend delivery",()=>{
  assert.deepEqual(readdirSync("server/research").sort(),["decision.js","quant.js"]);
  for(const name of ["decision.js","quant.js"]){
    const source=readFileSync("server/research/"+name,"utf8");
    assert.doesNotMatch(source,/\b(?:import|require|eval|globalThis|process\.env|fetch|WebSocket|XMLHttpRequest|Date\.now|localStorage|document)\b/);
  }
  assert.ok(WEB_ASSETS.every(p=>!p.startsWith("server/")));
});
