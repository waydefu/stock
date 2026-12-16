import test from "node:test";
import assert from "node:assert/strict";
import {existsSync,readdirSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {WEB_ASSETS} from "../scripts/stage-web.js";

const FORBIDDEN_PATTERNS=[
  {pattern:/archive[/\\]stock-v1/,reason:"Forbidden reference to archive/stock-v1"},
  {pattern:/\bprocess\s*\??\.\s*env\b/,reason:"Forbidden environment secret access"},
  {pattern:/\bprocess\s*(?:\??\.)?\[\s*["'`]env["'`]\s*\]/,reason:"Forbidden environment secret access"},
  {pattern:/\{[^}]*\benv\b[^}]*\}\s*=\s*process\b/,reason:"Forbidden environment secret access"},
  {pattern:/["'`](?:node:)?process["'`]/,reason:"Forbidden environment secret access (node:process import)"},
  {pattern:/\b(?:globalThis|window|self)\s*(?:\??\.\s*process|(?:\??\.)?\[\s*["'`]process["'`]\s*\])/,reason:"Forbidden environment secret access"},
  {pattern:/\bReflect\.get\s*\(\s*(?:process|globalThis)\b/,reason:"Forbidden environment secret access"},
  {pattern:/\b(?:os\.environ|getenv\s*\()/,reason:"Forbidden environment secret access"},
  {pattern:/\b(?:eval\s*\(|new\s+Function\b)/,reason:"Forbidden dynamic code execution"},
  {pattern:/\/api\/v3\/order|\/fapi\/v1\/order|\/sapi\//,reason:"Forbidden live order/account API endpoint"},
  {pattern:/X-MBX-APIKEY/i,reason:"Forbidden secret-like API key header"}
];

const JS_EXT=/\.[cm]?js$/;
const RESEARCH_SOURCE_EXT=/\.(?:[cm]?js|sql|py|sh|ts|json)$/;
const RESEARCH_SPECIFIER_RE=/(?:^|\/)research(?:\/|$)/;

function stripJsComments(source){
  return source.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    m=>(m.startsWith("/*")||m.startsWith("//"))?" ":m
  );
}

function tokenizeJs(source){
  const tokens=[];
  const re=/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*|[A-Za-z_$][A-Za-z0-9_$]*|[(){}[\];,.]/g;
  let m;
  while((m=re.exec(source))!==null){
    const raw=m[0];
    if(raw.startsWith("/*")||raw.startsWith("//"))continue;
    if(raw[0]==='"'||raw[0]==="'"||raw[0]==="`"){
      tokens.push({type:"string",value:raw.slice(1,-1)});
    }else if(/^[A-Za-z_$]/.test(raw)){
      tokens.push({type:"ident",value:raw});
    }else{
      tokens.push({type:"punct",value:raw});
    }
  }
  return tokens;
}

export function validateResearchSource(path,source){
  const checked=JS_EXT.test(path)?stripJsComments(source):source;
  for(const {pattern,reason} of FORBIDDEN_PATTERNS){
    assert.doesNotMatch(checked,pattern,`${reason}: ${path}`);
  }
}

export function assertNoResearchImport(path,source){
  const tokens=tokenizeJs(source);
  for(let i=0;i<tokens.length;i++){
    const tok=tokens[i];
    if(tok.type!=="ident")continue;
    if((tok.value==="import"||tok.value==="from")&&tokens[i+1]?.type==="string"){
      assert.doesNotMatch(
        tokens[i+1].value,
        RESEARCH_SPECIFIER_RE,
        `Production file must not import research/: ${path}`
      );
    }else if(
      (tok.value==="import"||tok.value==="require")&&
      tokens[i+1]?.type==="punct"&&
      tokens[i+1].value==="("&&
      tokens[i+2]?.type==="string"
    ){
      assert.doesNotMatch(
        tokens[i+2].value,
        RESEARCH_SPECIFIER_RE,
        `Production file must not import research/: ${path}`
      );
    }
  }
}

export function listFilesByExt(root,{skipDirs=[],ext=JS_EXT}={}){
  if(!existsSync(root))return [];
  const results=[];
  function walk(dir){
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      const full=join(dir,entry.name);
      const norm=full.replaceAll("\\","/");
      if(entry.isDirectory()){
        if(skipDirs.includes(norm))continue;
        walk(full);
      }else if(entry.isFile()&&ext.test(entry.name)){
        results.push(norm);
      }
    }
  }
  walk(root);
  return results.sort();
}

test("research/ is excluded from WEB_ASSETS and never imported by js/ or server/",()=>{
  assert.ok(WEB_ASSETS.every(p=>!p.startsWith("research/")&&!p.includes("/research/")));
  for(const dir of ["js","server"]){
    for(const file of listFilesByExt(dir)){
      assertNoResearchImport(file,readFileSync(file,"utf8"));
    }
  }
});

test("assertNoResearchImport rejects real imports (incl. commented) without false positives on strings",()=>{
  const badImports=[
    'import "../research/init.js";',
    'import /* comment */ "../research/init.mjs";',
    'import { x } from "../research/foo.js";',
    'import { x } from /* benign comment */ "../../research/review-marker.mjs";',
    'export { y } from // line comment\n "../research/bar.js";',
    'import(/* comment */ "../research/bar.js")',
    'import(`../research/bar.js`)',
    'require(/* comment */ "../research/baz.cjs")'
  ];
  for(const snippet of badImports){
    assert.throws(()=>assertNoResearchImport("js/bad.js",snippet),`Expected failure for: ${snippet}`);
  }
  // Ordinary prose string literals must NOT trigger false positives
  assertNoResearchImport("server/ok.js",'const note = "Read the examples from \'../research/fixtures.mjs\' offline";');
  assertNoResearchImport("server/ok.js",'import { x } from "./contract.js"; // from "../research/doc.js"');
});

test("all existing research source/SQL/config files (excluding research/data/) pass redline validator",()=>{
  const files=listFilesByExt("research",{skipDirs:["research/data"],ext:RESEARCH_SOURCE_EXT});
  for(const file of files){
    validateResearchSource(file,readFileSync(file,"utf8"));
  }
});

test("research redline validator rejects forbidden patterns in JS, node:process, and SQL",()=>{
  const badSnippets=[
    ["research/bad.js","const k = process.env.BINANCE_API_KEY;"],
    ["research/bad.js","const k = process['env'].SECRET;"],
    ["research/bad.js","const { env } = process; console.log(env.LANG);"],
    ["research/locale.mjs",'import { env } from "node:process"; console.log(env.LANG);'],
    ["research/locale.mjs",'import proc from "process"; console.log(proc);'],
    ["research/bad.js","const p = globalThis.process;"],
    ["research/bad.js","Reflect.get(process, 'env');"],
    ["research/bad.js","fetch('/api/v3/order', { method: 'POST' });"],
    ["research/bad.js","fetch('/fapi/v1/order');"],
    ["research/bad.js","fetch('/sapi/v1/capital/config/getall');"],
    ["research/bad.js","eval('1');"],
    ["research/bad.js","new Function('return 1')();"],
    ["research/bad.js","import x from '../archive/stock-v1/foo.js';"],
    ["research/bad.js","const headers = { 'X-MBX-APIKEY': 'abc' };"],
    ["research/bad.sql","SELECT * FROM read_csv('archive/stock-v1/review-fixture.csv');"],
    ["research/bad.sql","SELECT getenv('BINANCE_API_KEY');"],
    ["research/bad.py","import os; k = os.environ['SECRET']"]
  ];
  for(const [path,snippet] of badSnippets){
    assert.throws(()=>validateResearchSource(path,snippet),`Expected failure for: ${path} -> ${snippet}`);
  }
  // Allowed DuckDB SQL reading research/data/ and CLI process.argv pass cleanly
  validateResearchSource("research/ok.sql","SELECT * FROM read_csv('research/data/sample.csv');");
  validateResearchSource("research/cli.js","const args = process.argv.slice(2); process.exitCode = 0;");
  assert.ok(RESEARCH_SOURCE_EXT.test("query.sql"));
  assert.ok(!RESEARCH_SOURCE_EXT.test("README.md"));
});

test(".gitignore excludes research data and analytical artifacts",()=>{
  const gitignore=readFileSync(".gitignore","utf8").split(/\r?\n/).map(l=>l.trim());
  for(const entry of ["research/data/","*.duckdb","*.duckdb.wal","*.parquet"]){
    assert.ok(gitignore.includes(entry),`Missing .gitignore entry: ${entry}`);
  }
});

test("native.yml retains workflow_dispatch and uses fail-closed paths-ignore only for isolated research/docs",()=>{
  const nativeYml=readFileSync(".github/workflows/native.yml","utf8");
  assert.match(nativeYml,/^\s*workflow_dispatch:/m);
  const prBlock=nativeYml.match(/^\s*pull_request:\s*\n([\s\S]*?)(?=^\s*push:|^\s*workflow_dispatch:)/m)?.[1]??"";
  const pushBlock=nativeYml.match(/^\s*push:\s*\n([\s\S]*?)(?=^\s*workflow_dispatch:)/m)?.[1]??"";
  const allowedIgnores=new Set([
    "research/**",
    "docs/**",
    "skills/**",
    "tests/research-*.test.js"
  ]);
  for(const [name,block] of [["pull_request",prBlock],["push",pushBlock]]){
    assert.doesNotMatch(block,/^\s*paths:\s*$/m,`${name} must use fail-closed paths-ignore rather than allowlist paths`);
    assert.match(block,/^\s*paths-ignore:\s*$/m,`Missing paths-ignore under ${name}`);
    const entries=[...block.matchAll(/^\s*-\s+(.+)$/gm)].map(m=>m[1].trim());
    assert.equal(entries.length,allowedIgnores.size,`Unexpected paths-ignore count under ${name}`);
    for(const entry of entries){
      assert.ok(allowedIgnores.has(entry),`Unapproved paths-ignore entry under ${name}: ${entry}`);
    }
  }
});
