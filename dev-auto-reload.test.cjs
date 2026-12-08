'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
(async () => {
  let revision = 'a'.repeat(64), timer, reloads = 0, data = {};
  const chrome = {storage:{local:{get:async k=>({[k]:data[k]}),set:async v=>Object.assign(data,v)}},alarms:{create(){},onAlarm:{addListener(){}}},runtime:{reload(){reloads++;}}};
  vm.runInNewContext(fs.readFileSync('plugin-lite/dev_reload_notice.js','utf8'), {chrome,fetch:async()=>({ok:true,json:async()=>({protocol:'soutui-dev-notice-v1',revision})}),AbortSignal,setInterval:f=>{timer=f;}});
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(reloads,0,'first connection must establish baseline');
  revision = 'b'.repeat(64); timer();
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(reloads,1,'changed revision triggers reload');
  timer(); await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(reloads,1,'unchanged revision must not reload again');
  console.log('PASS: initial baseline, automatic reload on change, no repeat reload');
})().catch(e=>{console.error(e);process.exitCode=1;});
