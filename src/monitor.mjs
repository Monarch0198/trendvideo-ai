// Operator-only scheduled delivery. No customer data or URLs in messages.
import { decimalUnits } from './budget.mjs';
export function reportWindow(now) {
 const d=new Date(now+3*3600000);
 if(d.getUTCHours()<9) return null;
 const end=Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate())-3*3600000;
 return {day:new Date(end+3*3600000-86400000).toISOString().slice(0,10),start:end/1000-86400,end:end/1000};
}
const rub=k=>(k/100).toFixed(2)+' ₽';
export function estimate(amount,cost,env) {
 const rate=decimalUnits(env.MIXMEDIA_USD_RUB);
 const fee=decimalUnits(env.MONITOR_FEE_PERCENT);
 const tax=decimalUnits(env.MONITOR_TAX_PERCENT);
 if(!rate || cost==null || fee==null || tax==null || fee+tax>1000000) return null;
 const generation=Math.ceil(cost*rate/1000000);
 const deductions=Math.ceil(amount*(fee+tax)/1000000);
 return {generation,deductions,margin:amount-generation-deductions};
}
function financial(amount,cost,env) {
 const e=estimate(amount,cost,env);
 return e ? 'Плановая стоимость генерации: '+rub(e.generation)+'\nОценка комиссии и налога: '+rub(e.deductions)+'\nРасчётный остаток: '+rub(e.margin)+' (без прочих расходов и возвратов)' :
 'Расчёт остатка недоступен: проверьте тариф, курс, комиссию и налог.';
}
async function message(env,row) {
 if(row.kind==='sale') return '💰 TrendVideo AI: подтверждена оплата\nСумма: '+rub(row.amount_k)+'\n'+financial(row.amount_k,row.cost_u,env);
 if(row.kind==='failed') return '🚨 TrendVideo AI: ошибка генерации\nЗаказ: '+row.order_id+'\nПроверьте возврат поставщика и статус клиента.';
 if(row.kind==='completed') return null;
 const end=Date.parse(row.report_day+'T21:00:00Z')/1000;
 const start=end-86400;
 // Payment-cohort estimate, not actual cash accounting. Completion/failure are attempts.
 const stats=await env.DB.prepare(`SELECT
 count(CASE WHEN kind='sale' THEN 1 END) sales,
 coalesce(sum(CASE WHEN kind='sale' THEN amount_k END),0) revenue,
 CASE WHEN count(CASE WHEN kind='sale' THEN 1 END)=count(CASE WHEN kind='sale' THEN cost_u END)
 THEN coalesce(sum(CASE WHEN kind='sale' THEN cost_u END),0) END cost,
 count(CASE WHEN kind='completed' THEN 1 END) completed,
 count(CASE WHEN kind='failed' THEN 1 END) failed
 FROM monitor_events WHERE at_s>=? AND at_s<?`).bind(start,end).first();
 const balance=await env.DB.prepare('SELECT rub_u,observed_at FROM mixmedia_state WHERE id=1').first();
 const fresh=balance?.rub_u!=null && balance.observed_at>=Math.floor(Date.now()/1000)-120 && balance.observed_at<=Math.floor(Date.now()/1000);
 return '📊 TrendVideo AI — '+row.report_day+' (МСК)\nОплат: '+stats.sales+'\nЗавершённых генераций: '+stats.completed+'\nОшибок (попыток): '+stats.failed+'\nВыручка до возвратов: '+rub(stats.revenue)+'\n'+financial(stats.revenue,stats.cost,env)+'\nБаланс MixMedia: '+(fresh?rub(balance.rub_u/100):'нет свежих данных');
}
export async function pollMonitor(env,now=Date.now()) {
 if(env.TELEGRAM_MONITOR_ENABLED!=='true'||!env.TELEGRAM_BOT_TOKEN||!/^\d+$/.test(env.TELEGRAM_CHAT_ID||'')) return;
 const db=env.DB;
 // A crash after sending is ambiguous: quarantine, never auto-resend.
 await db.prepare("UPDATE monitor_events SET state='uncertain' WHERE state='sending' AND lease_until<=unixepoch()").run();
 const w=reportWindow(now);
 if(w) await db.prepare("INSERT OR IGNORE INTO monitor_events(event_key,kind,report_day) VALUES(?,'daily',?)").bind('daily:'+w.day,w.day).run();
 await db.prepare("UPDATE monitor_events SET state='sent' WHERE kind='completed' AND state='pending'").run();
 for(let i=0;i<5;i++){
  const owner=crypto.randomUUID();
  const row=await db.prepare(`UPDATE monitor_events SET state='sending',owner=?,lease_until=unixepoch()+60
   WHERE event_key=(SELECT event_key FROM monitor_events WHERE state='pending' ORDER BY at_s,event_key LIMIT 1)
   AND state='pending' RETURNING *`).bind(owner).first();
  if(!row) break;
  try {
   const text=await message(env,row);
   const response=await fetch('https://api.telegram.org/bot'+env.TELEGRAM_BOT_TOKEN+'/sendMessage',{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(5000),headers:{'Content-Type':'application/json'},
    body:JSON.stringify({chat_id:env.TELEGRAM_CHAT_ID,text})
   });
   const body=await response.json();
   if(!response.ok||body.ok!==true||!Number.isSafeInteger(body.result?.message_id)) throw new Error('Unconfirmed');
   await db.prepare("UPDATE monitor_events SET state='sent',message_id=? WHERE event_key=? AND owner=? AND state='sending'").bind(body.result.message_id,row.event_key,owner).run();
  } catch {
   await db.prepare("UPDATE monitor_events SET state='uncertain' WHERE event_key=? AND owner=? AND state='sending'").bind(row.event_key,owner).run();
   console.warn('Operator notification requires review');
  }
 }
}
