import test from 'node:test';
import assert from 'node:assert/strict';
import { reportWindow, estimate } from '../src/monitor.mjs';
test('Moscow daily window starts at 09:00',()=>{
 assert.equal(reportWindow(Date.parse('2026-12-16T05:59:59Z')),null);
 assert.deepEqual(reportWindow(Date.parse('2026-12-16T06:00:00Z')),{
 day:'2026-12-15',start:Date.parse('2026-12-14T21:00:00Z')/1000,end:Date.parse('2026-12-15T21:00:00Z')/1000});
});
test('unknown financial settings never imply zero expense',()=>{
 assert.equal(estimate(2900,580,{}),null);
 assert.equal(estimate(2900,null,{MIXMEDIA_USD_RUB:'95',MONITOR_FEE_PERCENT:'4',MONITOR_TAX_PERCENT:'4'}),null);
 assert.deepEqual(estimate(2900,580,{MIXMEDIA_USD_RUB:'95',MONITOR_FEE_PERCENT:'4',MONITOR_TAX_PERCENT:'4'}),{generation:551,deductions:232,margin:2117});
});
