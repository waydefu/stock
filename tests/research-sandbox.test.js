import test from "node:test";
import assert from "node:assert/strict";
import {existsSync,readdirSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {WEB_ASSETS} from "../scripts/stage-web.js";

const FORBIDDEN_PATTERNS=[
  {pattern:/archive[/\\]stock-v1/,reason:"Forbidden reference to archive/stock-v1"},
  {pattern:/\b(?:process\.env|os\.environ|getenv\s*\()/,reason:"Forbidden environment secret access"},
  {pattern:/\b(?:eval\s*\(|new\s+Function\b)/,reason:"Forbidden dynamic code execution"},
  {pattern:/\/api\/v3\/order|\/fapi\/v1\/order|\/sapi\//,reason:"Forbidden live order/account API endpoint"},
  {pattern:/X-MBX-APIKEY/i,reason:"Forbidden secret-like API key header"}
];

const JS_EXT=/\.[cm]?js$/;
const RESEARCH_SOURCE_EXT=/\.(?:[cm]?js|sql|py|sh|ts|json)$/;

export function validateResearchSource(path,source){
  for(const {pattern,reason} of FORBIDDEN_PATTERNS){
    assert.doesNotMatch(source,pattern,`${reason}: ${path}`);
  }
}

function stripJsComments(source){
  return source.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    m=>(m.startsWith("/*")||m.startsWith("//"))?" ":m
  );
}

export function assertNoResearchImport(path,source){
  const stripped=stripJsComments(source);
  assert.doesNotMatch(
    stripped,
    /(?:\bfrom\s+|\bimport\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)["'`][^"'`]*(?:^|\/)research(?:\/|["'`])/,
    `Production file must not import research/: ${path}`
  );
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

test("assertNoResearchImport rejects side-effect, named, commented, and dynamic research imports",()=>{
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
  assertNoResearchImport("server/ok.js",'import { x } from "./contract.js"; // https://example.com/research/doc');
});

test("all existing research source/SQL/config files (excluding research/data/) pass redline validator",()=>{
  const files=listFilesByExt("research",{skipDirs:["research/data"],ext:RESEARCH_SOURCE_EXT});
  for(const file of files){
    validateResearchSource(file,readFileSync(file,"utf8"));
  }
});

test("research redline validator rejects forbidden patterns in JS and SQL",()=>{
  const badSnippets=[
    ["research/bad.js","const k = process.env.BINANCE_API_KEY;"],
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
  // Allowed DuckDB SQL reading research/data/ passes cleanly
  validateResearchSource("research/ok.sql","SELECT * FROM read_csv('research/data/sample.csv');");
  assert.ok(RESEARCH_SOURCE_EXT.test("query.sql"));
  assert.ok(!RESEARCH_SOURCE_EXT.test("README.md"));
});

test(".gitignore excludes research data and analytical artifacts",()=>{
  const gitignore=readFileSync(".gitignore","utf8").split(/\r?\n/).map(l=>l.trim());
  for(const entry of ["research/data/","*.duckdb","*.duckdb.wal","*.parquet"]){
    assert.ok(gitignore.includes(entry),`Missing .gitignore entry: ${entry}`);
  }
});

test("native.yml retains workflow_dispatch and enforces frontend/native path filters",()=>{
  const nativeYml=readFileSync(".github/workflows/native.yml","utf8");
  assert.match(nativeYml,/^\s*workflow_dispatch:/m);
  const prBlock=nativeYml.match(/^\s*pull_request:\s*\n([\s\S]*?)(?=^\s*push:|^\s*workflow_dispatch:)/m)?.[1]??"";
  const pushBlock=nativeYml.match(/^\s*push:\s*\n([\s\S]*?)(?=^\s*workflow_dispatch:)/m)?.[1]??"";
  const requiredPaths=[
    "src-tauri/**",
    "js/**",
    "css/**",
    "index.html",
    "package.json",
    "package-lock.json",
    ".npmrc",
    ".gitattributes",
    "scripts/module-contract.js",
    ".github/workflows/native.yml"
  ];
  for(const [name,block] of [["pull_request",prBlock],["push",pushBlock]]){
    assert.match(block,/^\s*paths:\s*$/m,`Missing paths filter under ${name}`);
    for(const p of requiredPaths){
      assert.ok(block.includes(`- ${p}`),`Missing ${p} in ${name} paths`);
    }
  }
});
