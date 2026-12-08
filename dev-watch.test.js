'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const http = require('node:http');
const {spawn} = require('node:child_process');
const path = require('node:path');
const delay = ms => new Promise(r => setTimeout(r,ms));
async function main() {
  const child = process.env.DEV_WATCH_EXISTING ? null : spawn(process.execPath, ['dev-watch.js'], {cwd:__dirname, stdio:'inherit'});
  try {
    const get = (url, headers={}) => new Promise((resolve,reject) => { const req = http.get(url,{headers},res => {let s=''; res.on('data',x=>s+=x); res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:s}));}); req.on('error',reject); });
    let first;
    for (let i=0;i<30;i++) {try {first=await get('http://127.0.0.1:18978/version'); break;} catch {await delay(100);} }
    assert.equal(first.status,200); assert.equal(first.headers['access-control-allow-origin'],undefined);
    const v = JSON.parse(first.body); assert.match(v.revision,/^[a-f0-9]{64}$/);
    assert.equal((await get('http://127.0.0.1:18978/version',{Host:'attacker.test:18978'})).status,404);
    assert.equal((await get('http://127.0.0.1:18978/reload')).status,404);
    const temp = path.join(__dirname,'plugin-lite','dev-watch-test-temporary');
    try {fs.writeFileSync(temp,'one'); const a=JSON.parse((await get('http://127.0.0.1:18978/version')).body).revision; fs.writeFileSync(temp,'two'); const b=JSON.parse((await get('http://127.0.0.1:18978/version')).body).revision; assert.notEqual(a,b);}
    finally {fs.rmSync(temp,{force:true});}
    let version = 'a'.repeat(64), tick, alarm, notices=0, reloads=0, stored={};
    const chrome = {storage:{local:{get:async k=>({[k]:stored[k]}),set:async v=>Object.assign(stored,v)}},notifications:{create:async()=>{notices++;}},alarms:{create:()=>{},onAlarm:{addListener:f=>{alarm=f;}}},runtime:{reload:()=>{reloads++;}}};
    const ctx = {chrome,fetch:async()=>({ok:true,json:async()=>({protocol:'soutui-dev-notice-v1',revision:version})}),AbortSignal,setInterval:f=>{tick=f;}};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'plugin-lite/dev_reload_notice.js'),'utf8'),ctx);
    await delay(10); assert.equal(notices,0); version='b'.repeat(64); tick(); await delay(10); assert.equal(notices,1); tick(); await delay(10); assert.equal(notices,1); alarm({name:'soutui-dev-change-check'}); await delay(10); assert.equal(reloads,0);
    console.log('PASS: HTTP fingerprint, change detection, no CORS, host filter, no reload endpoint, extension baseline/change/dedup/no reload');
  } finally {if (child) child.kill();}
}
main().catch(err=>{console.error(err);process.exitCode=1;});
