import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import worker from "./worker.pilot.js";
class D1 {
 constructor(){this.db=new DatabaseSync(":memory:")}
 prepare(sql){
  const db=this.db;
  const make=args=>({bind(...a){return make(a)},async first(){return db.prepare(sql).get(...args)||null},async all(){return {results:db.prepare(sql).all(...args)}},async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}}},sync(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}}}});
  return make([]);
 }
 async batch(statements){this.db.exec("BEGIN");try{const result=statements.map(x=>x.sync());this.db.exec("COMMIT");return result}catch(e){this.db.exec("ROLLBACK");throw e}}
}
function harness({enabled=true}={}){
 const messages=[],env={BOT_TOKEN:"MOCK_TEST_TOKEN_NOT_REAL",WEBHOOK_SECRET:"mock-test-secret",COMMERCE_ENABLED:enabled?"1":"0",COMMERCE_OWNER_ID:"9",COMMERCE_DB:new D1(),DB:new D1(),AI:{async run(){return{response:"Тестовый ответ тренера"}}}};
 let update=0;
 const original=globalThis.fetch;
 globalThis.fetch=async (url,options)=>{
   assert.match(url,/^https:\/\/api\.telegram\.org\/botMOCK_TEST_TOKEN_NOT_REAL\//);
   messages.push({method:url.split("/").at(-1),...JSON.parse(options.body)});
   return new Response(JSON.stringify({ok:true,result:{message_id:1}}));
 };
 async function call(uid,text,{id=++update,secret=env.WEBHOOK_SECRET,photo}={}){
  const pending=[],customer={chat:{id:uid,type:"private"},from:{id:uid,is_bot:false},...(photo?{caption:text,photo:[{file_id:photo}]}:{text})};
  const r=await worker.fetch(new Request("https://example.test/webhook",{method:"POST",headers:{"X-Telegram-Bot-Api-Secret-Token":secret,"Content-Type":"application/json"},body:JSON.stringify({update_id:id,message:customer})}),env,{waitUntil(p){pending.push(p)}});
  await Promise.all(pending);return {status:r.status,text:messages.filter(m=>m.chat_id===uid).at(-1)?.text, last:messages.at(-1)};
 }
 async function click(uid,data,from=uid){
  const pending=[],r=await worker.fetch(new Request("https://example.test/webhook",{method:"POST",headers:{"X-Telegram-Bot-Api-Secret-Token":env.WEBHOOK_SECRET,"Content-Type":"application/json"},body:JSON.stringify({update_id:++update,callback_query:{id:"mock-callback",from:{id:from,is_bot:false},message:{chat:{id:uid,type:"private"}},data}})}),env,{waitUntil(p){pending.push(p)}});
  await Promise.all(pending);return r.status;
 }
 return {env,messages,call,click,close(){globalThis.fetch=original;env.DB.db.close();env.COMMERCE_DB.db.close()}};
}
const token=(text,cmd)=>text.match(new RegExp("/"+cmd+" ([a-f0-9]{32})"))?.[1];
function future(hours=24){return new Date(Date.now()+hours*3600000+10800000).toISOString().slice(0,16).replace("T"," ")}
test("trainer remains separate; disabled commerce never changes tables; authenticated webhook",async()=>{
 const h=harness({enabled:false});
 try{
  assert.equal((await h.call(1,"/shop")).text,"Магазин и онлайн-запись ещё не подключены. Фитнес-тренер доступен через /help.");
  assert.equal(h.env.COMMERCE_DB.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table'").get().n,0);
  assert.match((await h.call(1,"/start")).text,/Чемпион AI/);
  assert.equal((await h.call(1,"Привет")).text,"Тестовый ответ тренера");
  assert.equal((await h.call(1,"/shop",{secret:"wrong"})).status,403);
 }finally{h.close()}
});
test("store admin, search, photo, idempotent cart, checkout and receipt, status, isolation",async()=>{
 const h=harness();try{
  assert.match((await h.call(1,"/product_set p1 | Чай | 400 | 2 | Зелёный")).text,/только для владельца/);
  assert.match((await h.call(9,"/product_set __proto__ | bad | 400 | 2 | bad")).text,/Формат/);
  assert.match((await h.call(9,"/product_set p1 | Чай | 400 | 2 | Зелёный")).text,/сохранён/);
  await h.call(9,"/product_photo p1",{photo:"mock-photo"});
  const product=await h.call(1,"/product p1");assert.equal(product.last.method,"sendPhoto");assert.equal(product.last.photo,"mock-photo");
  assert.match((await h.call(1,"/search ЗЕЛЕНЫЙ")).text,/Чай/);
  await h.call(1,"/add p1",{id:501});await h.call(1,"/add p1",{id:501});
  assert.match((await h.call(1,"/cart")).text,/Чай × 1/);
  await h.call(1,"/add p1",{id:502});
  assert.match((await h.call(1,"/add p1")).text,/лимит/);
  const old=token((await h.call(1,"/checkout")).text,"order_confirm");
  await h.call(9,"/product_set p1 | Чай | 500 | 2 | Зелёный");
  assert.match((await h.call(1,"/order_confirm "+old)).text,/устарело/);
  const t=token((await h.call(1,"/checkout")).text,"order_confirm");
  assert.match((await h.call(2,"/order_confirm "+t)).text,/устарело/);
  assert.match((await h.call(1,"/order_confirm "+t)).text,/1\s000 ₽/);
  assert.match((await h.call(1,"/order_confirm "+t)).text,/уже сохранена/);
  assert.equal(h.env.COMMERCE_DB.db.prepare("SELECT COUNT(*) n FROM ch4_orders").get().n,1);
  assert.match((await h.call(2,"/order 1")).text,/не найдена/);
  assert.match((await h.call(1,"/order_state 1 accepted")).text,/только для владельца/);
  await h.call(9,"/order_state 1 accepted");await h.call(9,"/order_state 1 done");
  assert.match((await h.call(9,"/shop_stats all")).text,/Выполнена: 1 · 1\s000 ₽/);
  await h.call(9,"/product_hide p1");assert.match((await h.call(1,"/search чай")).text,/Пока ничего нет/);
  await h.call(9,"/product_show p1");assert.match((await h.call(1,"/search чай")).text,/Чай/);
  await h.call(1,"/forget");assert.equal(h.env.COMMERCE_DB.db.prepare("SELECT COUNT(*) n FROM ch4_orders").get().n,1);
 }finally{h.close()}
});
test("slots overlap prevention, competing confirms, cancel and repeat-ticket protection",async()=>{
 const h=harness();try{
  const time=future(),overlap=future(24.5);
  assert.match((await h.call(1,"/slot_add "+time+" | 60 | Тренировка | 500")).text,/только для владельца/);
  assert.match((await h.call(9,"/slot_add "+time+" | 60 | Тренировка | 500")).text,/добавлен/);
  assert.match((await h.call(9,"/slot_add "+overlap+" | 30 | Другая | 0")).text,/пересекается/);
  assert.match((await h.call(9,"/slot_add 2026-02-31 10:00 | 30 | Другая | 0")).text,/Формат/);
  const a=token((await h.call(1,"/book 1")).text,"book_confirm");
  const b=token((await h.call(2,"/book 1")).text,"book_confirm");
  assert.match((await h.call(2,"/book_confirm "+a)).text,/устарело/);
  const results=await Promise.all([h.call(1,"/book_confirm "+a),h.call(2,"/book_confirm "+b)]);
  const slot=h.env.COMMERCE_DB.db.prepare("SELECT uid,ticket FROM ch4_slots WHERE id=1").get();
  assert.ok(["1","2"].includes(slot.uid));
  assert.equal(results.filter(x=>x.text?.includes("Запись сохранена")).length,1);
  const winner=Number(slot.uid),loser=winner===1?2:1,used=slot.ticket;
  assert.match((await h.call(winner,"/book_confirm "+used)).text,/уже сохранена/);
  assert.match((await h.call(loser,"/cancel_booking 1")).text,/не найдена/);
  assert.match((await h.call(winner,"/cancel_booking 1")).text,/отменена/);
  assert.match((await h.call(winner,"/book_confirm "+used)).text,/больше не активна/);
  const fresh=token((await h.call(loser,"/book 1")).text,"book_confirm");
  assert.match((await h.call(loser,"/book_confirm "+fresh)).text,/сохранена/);
  assert.match((await h.call(9,"/slot_hide 1")).text,/занят/);
  await h.call(9,"/booking_cancel 1");assert.match((await h.call(9,"/slot_hide 1")).text,/скрыт/);
 }finally{h.close()}
});

test("inline Telegram callbacks route to commerce only, reject mismatched sender",async()=>{
 const h=harness();try{
  await h.call(9,"/product_set p1 | Товар | 100 | 2 | Описание");
  const cat=await h.call(1,"/catalog");
  assert.equal(cat.last.reply_markup.inline_keyboard[0][0].callback_data,"/product p1");
  await h.click(1,"/product p1");
  assert.equal(h.messages.filter(m=>m.chat_id===1).at(-1).reply_markup.inline_keyboard[0][0].callback_data,"/add p1");
  await h.click(1,"/add p1",2);
  assert.match((await h.call(1,"/cart")).text,/пуста/);
  await h.click(1,"/add p1");
  const confirmation=await h.call(1,"/checkout");
  const data=confirmation.last.reply_markup.inline_keyboard[0][0].callback_data;
  assert.ok(new TextEncoder().encode(data).length<=64);
  await h.click(1,data);
  assert.equal(h.env.COMMERCE_DB.db.prepare("SELECT COUNT(*) n FROM ch4_orders").get().n,1);
  assert.ok(h.messages.some(m=>m.method==="answerCallbackQuery"));
 }finally{h.close()}
});
