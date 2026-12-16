import test from "node:test";
import assert from "node:assert/strict";
import {existsSync,readdirSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {WEB_ASSETS} from "../scripts/stage-web.js";

const FORBIDDEN_PATTERNS=[
  {pattern:/archive\/stock-v1/,reason:"Forbidden reference to archive/stock-v1"},
  {pattern:/\bprocess\.env\b/,reason:"Forbidden process.env access"},
  {pattern:/\b(?:eval\s*\(|new\s+Function\b)/,reason:"Forbidden dynamic code execution"},
  {pattern:/\/api\/v3\/order|\/fapi\/v1\/order|\/sapi\//,reason:"Forbidden live order/account API endpoint"},
  {pattern:/X-MBX-APIKEY/i,reason:"Forbidden secret-like API key header"}
];

export function validateResearchSource(path,source){
  for(const {pattern,reason} of FORBIDDEN_PATTERNS){
    assert.doesNotMatch(source,pattern,`${reason}: ${path}`);
  }
}

export function assertNoResearchImport(path,source){
  assert.doesNotMatch(
    source,
    /(?:\bfrom\s+|\bimport\s+|\bimport\s*\(|\brequire\s*\()\s*["'][^"']*(?:^|\/)research(?:\/|["'])/,
    `Production file must not import research/: ${path}`
  );
}

function listJsFiles(root,{skipDirs=[]}={}){
  if(!existsSync(root))return [];
  const results=[];
  function walk(dir){
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      const full=join(dir,entry.name);
      const norm=full.replaceAll("\\","/");
      if(entry.isDirectory()){
        if(skipDirs.includes(norm))continue;
        walk(full);
      }else if(entry.isFile()&&/\.[cm]?js$/.test(entry.name)){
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
    for(const file of listJsFiles(dir)){
      assertNoResearchImport(file,readFileSync(file,"utf8"));
    }
  }
});

test("assertNoResearchImport rejects side-effect, named, and dynamic research imports",()=>{
  const badImports=[
    'import "../research/init.js";',
    'import { x } from "../research/foo.js";',
    'import("../research/bar.js")'
  ];
  for(const snippet of badImports){
    assert.throws(()=>assertNoResearchImport("js/bad.js",snippet),`Expected failure for: ${snippet}`);
  }
});

test("all existing research/**/*.js files (excluding research/data/) pass redline validator",()=>{
  const files=listJsFiles("research",{skipDirs:["research/data"]});
  for(const file of files){
    validateResearchSource(file,readFileSync(file,"utf8"));
  }
});

test("research redline validator rejects forbidden patterns",()=>{
  const badSnippets=[
    "const k = process.env.BINANCE_API_KEY;",
    "fetch('/api/v3/order', { method: 'POST' });",
    "fetch('/fapi/v1/order');",
    "fetch('/sapi/v1/capital/config/getall');",
    "eval('1');",
    "new Function('return 1')();",
    "import x from '../archive/stock-v1/foo.js';",
    "const headers = { 'X-MBX-APIKEY': 'abc' };"
  ];
  for(const snippet of badSnippets){
    assert.throws(()=>validateResearchSource("research/bad.js",snippet),`Expected failure for: ${snippet}`);
  }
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
