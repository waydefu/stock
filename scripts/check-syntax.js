import {execFileSync} from "node:child_process";
import {existsSync,readdirSync} from "node:fs";
import {join} from "node:path";

function walk(p){
  for(const e of readdirSync(p,{withFileTypes:true})){
    const f=join(p,e.name);
    if(e.isDirectory()){
      if(f.replaceAll("\\","/")==="research/data")continue;
      walk(f);
    }else if(/\.[cm]?js$/.test(f)){
      execFileSync(process.execPath,["--check",f],{stdio:"inherit"});
    }
  }
}

for(const p of ["js","tests","scripts","server","research"]){
  if(existsSync(p))walk(p);
}
console.log("active syntax PASS");
