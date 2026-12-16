import test from 'node:test';
import assert from 'node:assert/strict';
import { reportWindow, estimate, authorizedCommand } from '../src/monitor.mjs';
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

test('only exact private sender and chat may request commands',()=>{
 const update={update_id:1,message:{chat:{type:'private',id:123},from:{id:123,is_bot:false},text:'/balance'}};
 assert.equal(authorizedCommand(update,'123'),'/balance');
 assert.equal(authorizedCommand(update,'124'),null);
 assert.equal(authorizedCommand({...update,message:{...update.message,chat:{type:'group',id:123}}},'123'),null);
 assert.equal(authorizedCommand({...update,message:{...update.message,text:'/pay'}},'123'),null);
});

test('financial estimate rounds fractional kopecks up and reports losses', () => {
  const settings = { MIXMEDIA_USD_RUB: '95', MONITOR_FEE_PERCENT: '4', MONITOR_TAX_PERCENT: '4' };
  assert.deepEqual(estimate(26900, 19530, settings), { generation: 18554, deductions: 2152, margin: 6194 });
  assert.deepEqual(estimate(26900, 19530, { ...settings, MIXMEDIA_USD_RUB: '130' }),
    { generation: 25389, deductions: 2152, margin: -641 });
  for (const invalid of [{ MIXMEDIA_USD_RUB: '0' }, { MONITOR_FEE_PERCENT: '-1' },
    { MONITOR_TAX_PERCENT: '97' }, { MONITOR_TAX_PERCENT: '' }]) {
    assert.equal(estimate(26900, 19530, { ...settings, ...invalid }), null);
  }
});
