// Operator-only scheduled delivery. No customer data or URLs in messages.
import { decimalUnits } from './budget.mjs';
import { epochSeconds } from './sql-time.mjs';
import { timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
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
 if(!Number.isSafeInteger(amount)||amount<0||!Number.isSafeInteger(cost)||cost<0) return null;
 const generation=Number((BigInt(cost)*BigInt(rate)+999999n)/1000000n);
 const deductions=Number((BigInt(amount)*BigInt(fee+tax)+999999n)/1000000n);
 if(!Number.isSafeInteger(generation)||!Number.isSafeInteger(deductions)) return null;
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
 if(row.kind==='stuck') return '⚠️ TrendVideo AI: генерация не завершена более 25 минут. Заказ: '+row.order_id+'\nПроверьте статус; не запускайте повторно без подтверждения.';
 if(row.kind==='command') return commandText(env,row.command);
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
 await db.prepare(`INSERT OR IGNORE INTO monitor_events(event_key,kind,order_id)
  SELECT 'stuck:'||generation_attempt_id,'stuck',id FROM orders
  WHERE payment_provider='robokassa' AND status='generating' AND generation_attempt_id IS NOT NULL
  AND ${epochSeconds('generation_started_at')}<unixepoch()-1500
  AND NOT EXISTS (SELECT 1 FROM monitor_events WHERE event_key='stuck:'||orders.generation_attempt_id)
  ORDER BY generation_started_at LIMIT 100`).run();
 const w=reportWindow(now);
 if(w) await db.prepare("INSERT OR IGNORE INTO monitor_events(event_key,kind,report_day) VALUES(?,'daily',?)").bind('daily:'+w.day,w.day).run();
 await db.prepare("UPDATE monitor_events SET state='sent' WHERE kind='completed' AND state='pending'").run();
 for(let i=0;i<5;i++){
  const owner=crypto.randomUUID();
  const row=await db.prepare(`UPDATE monitor_events SET state='sending',owner=?,lease_until=unixepoch()+60
   WHERE event_key=(SELECT event_key FROM monitor_events WHERE state='pending'
    ORDER BY (kind='daily') DESC,at_s,event_key LIMIT 1)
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

export const monitorCallbackPath='/api/operator-telegram';
export function authorizedCommand(update,chatId) {
 const m=update?.message;
 if(!Number.isSafeInteger(update?.update_id)||update.update_id<0||
  m?.chat?.type!=='private'||String(m.chat.id)!==chatId||
  String(m.from?.id)!==chatId||m.from?.is_bot!==false) return null;
 const command=typeof m.text==='string'?m.text.trim():'';
 return ['/balance','/stats','/orders','/status','/start','/help'].includes(command)?command:null;
}
export async function monitorCallback(request,env) {
 if(env.TELEGRAM_MONITOR_ENABLED!=='true'||request.method!=='POST') return new Response(null,{status:404});
 const secret=env.TELEGRAM_WEBHOOK_SECRET||'';
 const supplied=request.headers.get('X-Telegram-Bot-Api-Secret-Token')||'';
 if(!/^[A-Za-z0-9_-]{32,256}$/.test(secret)||Buffer.byteLength(supplied)!==Buffer.byteLength(secret)||
  !timingSafeEqual(Buffer.from(secret),Buffer.from(supplied))) return new Response(null,{status:403});
 if(!request.body) return new Response(null,{status:400});
 let size=0; const chunks=[];
 for await(const chunk of request.body){size+=chunk.length;if(size>32768)return new Response(null,{status:413});chunks.push(chunk);}
 let update;
 try{update=JSON.parse(Buffer.concat(chunks).toString());}catch{return new Response(null,{status:400});}
 const command=authorizedCommand(update,env.TELEGRAM_CHAT_ID);
 if(command) await env.DB.prepare("INSERT OR IGNORE INTO monitor_events(event_key,kind,command) VALUES(?,'command',?)").bind('command:'+update.update_id,command).run();
 return new Response('OK');
}
async function commandText(env,command) {
 if(command==='/start'||command==='/help')return 'TrendVideo AI Monitor\n/balance — баланс\n/stats — вчерашняя статистика\n/orders — статусы заказов\n/status — состояние мониторинга';
 if(command==='/stats'){
  const shifted=new Date(Date.now()+3*3600000);
  const day=new Date(Date.UTC(shifted.getUTCFullYear(),shifted.getUTCMonth(),shifted.getUTCDate())-86400000).toISOString().slice(0,10);
  return message(env,{kind:'daily',report_day:day});
 }
 if(command==='/balance'){
  const b=await env.DB.prepare('SELECT rub_u,observed_at FROM mixmedia_state WHERE id=1').first();
  const now=Math.floor(Date.now()/1000);
  return b?.rub_u!=null&&b.observed_at>=now-120&&b.observed_at<=now?'Баланс MixMedia: '+rub(b.rub_u/100):'Баланс MixMedia: нет свежих данных';
 }
 if(command==='/orders'){
  const rows=await env.DB.prepare("SELECT status,count(*) AS n FROM orders WHERE payment_provider='robokassa' AND status IN ('paid','generating','failed','completed') GROUP BY status").all();
  const counts=Object.fromEntries(rows.results.map(r=>[r.status,r.n]));
  return 'Реальные заказы (все время)\nОжидают генерации: '+(counts.paid||0)+'\nГенерируются: '+(counts.generating||0)+'\nОшибки: '+(counts.failed||0)+'\nГотовы: '+(counts.completed||0);
 }
 const row=await env.DB.prepare("SELECT count(CASE WHEN state='pending' THEN 1 END) pending,count(CASE WHEN state='uncertain' THEN 1 END) uncertain FROM monitor_events").first();
 return 'Мониторинг активен\nВ очереди: '+row.pending+'\nТребуют проверки доставки: '+row.uncertain+'\nЭто не проверка доступности всего сайта.';
}
