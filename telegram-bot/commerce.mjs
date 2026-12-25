/* Champion 0.4 pilot. Independent tables, no payments or network beyond Telegram.
   UTC+03 fixed Moscow wall time for slots. Admin identity from private env. */
const SCHEMA=[
 "CREATE TABLE IF NOT EXISTS ch4_products (id TEXT PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL CHECK(price>0), description TEXT NOT NULL, lim INTEGER NOT NULL CHECK(lim BETWEEN 1 AND 20), active INTEGER NOT NULL DEFAULT 1, photo TEXT NOT NULL DEFAULT '')",
 "CREATE TABLE IF NOT EXISTS ch4_carts (uid TEXT PRIMARY KEY, rev INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL)",
 "CREATE TABLE IF NOT EXISTS ch4_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, ticket TEXT NOT NULL UNIQUE, items TEXT NOT NULL, total INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'new', created INTEGER NOT NULL)",
 "CREATE TABLE IF NOT EXISTS ch4_slots (id INTEGER PRIMARY KEY AUTOINCREMENT, start INTEGER NOT NULL, finish INTEGER NOT NULL, name TEXT NOT NULL, price INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1, uid TEXT, ticket TEXT UNIQUE)",
 "CREATE INDEX IF NOT EXISTS ch4_slots_time ON ch4_slots(start,finish)",
 "CREATE INDEX IF NOT EXISTS ch4_orders_uid ON ch4_orders(uid,id)",
 "CREATE TABLE IF NOT EXISTS ch4_booking_tickets (token TEXT PRIMARY KEY, uid TEXT NOT NULL, slot INTEGER NOT NULL, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)"
];
const commands=new Set("shop catalog search product cart add sub clear checkout order_confirm myorders order privacy booking slots book book_confirm mybooking cancel_booking commerce_admin product_set product_hide product_show product_photo orders order_state order_reply shop_stats slot_add slot_hide bookings booking_cancel".split(" "));
const admins=new Set("commerce_admin product_set product_hide product_show product_photo orders order_state order_reply shop_stats slot_add slot_hide bookings booking_cancel".split(" "));
const status={new:"Новая",accepted:"Принята",done:"Выполнена",cancelled:"Отменена"};
const transition={new:["accepted","cancelled"],accepted:["done","cancelled"],done:[],cancelled:[]};
const initial=()=>({items:{},recent:[],ticket:null});
const MAX=100, MAX_ITEMS=20;
const pidPattern=/^[a-zA-Z0-9_-]{1,24}$/;
const validPid=id=>typeof id==='string'&&pidPattern.test(id)&&!Object.hasOwn(Object.prototype,id);
const uidPattern=/^[1-9][0-9]{0,15}$/;
const nonce=()=>crypto.randomUUID().replaceAll("-","");
const now=()=>Math.floor(Date.now()/1000);
const amount=n=>n.toLocaleString("ru-RU")+" ₽";
const sdate=n=>new Date((n+10800)*1000).toISOString().slice(0,16).replace("T"," ")+" МСК";
const kb=(...rows)=>({keyboard:rows.map(r=>r.map(text=>({text}))),resize_keyboard:true,is_persistent:true});
const inline=(...pairs)=>({inline_keyboard:pairs.map(([text,callback_data])=>[{text,callback_data}])});
const shopMenu=kb(["/catalog","/cart"],["/search","/myorders"],["/booking","/help"]);
const bookMenu=kb(["/slots","/mybooking"],["/shop","/help"]);
const adminMenu=kb(["/orders","/bookings"],["/shop_stats","/commerce_admin"],["/help"]);
const textOK=(v,n)=>typeof v==="string"&&v.trim().length>0&&v.length<=n&&!/[\x00-\x1f\x7f]/.test(v);
function integer(s,min,max){return /^[0-9]{1,10}$/.test(s||"")&&Number(s)>=min&&Number(s)<=max?Number(s):null}
function parseDate(s){
 if(!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s))return null;
 const n=Date.parse(s.replace(" ","T")+":00+03:00");
 if(!Number.isFinite(n))return null;
 return sdate(n/1000).slice(0,16)===s?n/1000:null;
}
const params=(db,sql,...args)=>db.prepare(sql).bind(...args);
const run=(db,sql,...args)=>params(db,sql,...args).run();
const first=(db,sql,...args)=>params(db,sql,...args).first();
const all=async(db,sql,...args)=>(await params(db,sql,...args).all()).results||[];
const changed=r=>r.meta?.changes===1;
const initialized=new WeakMap();
async function setup(db){if(!initialized.has(db)){const p=db.batch(SCHEMA.map(s=>db.prepare(s))).catch(e=>{initialized.delete(db);throw e});initialized.set(db,p)}await initialized.get(db)}
async function cartRow(db,uid){
 const row=await first(db,"SELECT rev,payload FROM ch4_carts WHERE uid=?",uid);
 return row?{rev:row.rev,state:JSON.parse(row.payload)}:{rev:-1,state:initial()};
}
async function saveCart(db,uid,row,state){
 if(row.rev<0)return changed(await run(db,"INSERT OR IGNORE INTO ch4_carts(uid,payload) VALUES(?,?)",uid,JSON.stringify(state)));
 return changed(await run(db,"UPDATE ch4_carts SET rev=rev+1,payload=? WHERE uid=? AND rev=?",JSON.stringify(state),uid,row.rev));
}
async function catalog(db){return all(db,"SELECT * FROM ch4_products WHERE active=1 ORDER BY id LIMIT 100")}
function cartLines(products,items){
 const by=new Map(products.map(p=>[p.id,p]));
 return Object.entries(items).map(([id,qty])=>({id,qty,p:by.get(id)}));
}
function cartText(lines){
 if(!lines.length)return "Корзина пуста. /catalog";
 const good=lines.every(x=>x.p&&x.qty<=x.p.lim);
 const sum=lines.reduce((n,x)=>n+(x.p?x.qty*x.p.price:0),0);
 return "🛒 Корзина\n"+lines.map(x=>x.p?x.p.name+" × "+x.qty+" — "+amount(x.qty*x.p.price)+(x.qty>x.p.lim?" (лимит "+x.p.lim+")":""):"Недоступен: "+x.id+" × "+x.qty).join("\n")+"\nИтого: "+amount(sum)+(good?"\n/checkout — оформить заявку":"\nИсправь корзину: /sub ID или /clear")+"\n/clear — очистить";
}
const snapshot=lines=>lines.map(x=>({id:x.id,name:x.p.name,price:x.p.price,qty:x.qty})).sort((a,b)=>a.id.localeCompare(b.id));
const signature=items=>JSON.stringify(items);
function orderText(o){return "Заявка №"+o.id+" • "+status[o.status]+"\n"+JSON.parse(o.items).map(p=>p.name+" × "+p.qty+" — "+amount(p.price*p.qty)).join("\n")+"\nИтого: "+amount(o.total)}
export async function commerce(env,m,updateId,tg){
 const raw=typeof m.text==="string"?m.text.trim():typeof m.caption==="string"?m.caption.trim():"";
 const match=raw.match(/^\/([a-z_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
 if(!match||!commands.has(match[1].toLowerCase()))return false;
 const cmd=match[1].toLowerCase(),arg=(match[2]||"").trim(),uid=String(m.chat.id),owner=String(env.COMMERCE_OWNER_ID||"");
 const send=(text,menu)=>tg(env,"sendMessage",{chat_id:m.chat.id,text:text.slice(0,4000),...(menu?{reply_markup:menu}:{})});
 if(env.COMMERCE_ENABLED!=="1"||!uidPattern.test(owner)||!env.COMMERCE_DB){
    await send("Магазин и онлайн-запись ещё не подключены. Фитнес-тренер доступен через /help.");return true;
 }
 if(admins.has(cmd)&&uid!==owner){await send("Эта команда только для владельца.");return true}
 const db=env.COMMERCE_DB;
 const notify=async(text,chat=owner)=>{try{await tg(env,"sendMessage",{chat_id:Number(chat),text:text.slice(0,4000)});return true}catch{return false}};
 try{
  await setup(db);
  if(cmd==="shop"){await send("🛍 Магазин\nКаталог, корзина, заявки. Оплата не списывается.\n/privacy — данные.",shopMenu);return true}
  if(cmd==="booking"){await send("📅 Онлайн-запись\nВыбери свободный интервал: /slots. Время московское. /mybooking — мои записи; /privacy — данные.",bookMenu);return true}
  if(cmd==="privacy"){await send("Для корзины и записи хранятся Telegram ID, выбранные товары/время и статус. При подтверждении эти данные видит владелец. /clear очищает корзину; /cancel_booking ID отменяет будущую запись. Для удаления истории заявок обратись к владельцу. /forget удаляет только фитнес-данные. Оплата и фото еды здесь не принимаются.");return true}
  if(cmd==="catalog"||cmd==="search"){
   const [query,pagearg]=cmd==="search"?arg.split("|").map(s=>s.trim()):["",arg];
   const q=(query||"").toLocaleLowerCase("ru").replaceAll("ё","е");
   if(q.length>100){await send("Запрос до 100 символов.");return true}
   const ps=(await catalog(db)).filter(p=>!q||[p.id,p.name,p.description].join(" ").toLocaleLowerCase("ru").replaceAll("ё","е").includes(q));
   const page=Math.min(integer(pagearg,1,100)||1,Math.max(1,Math.ceil(ps.length/8)));
   await send((cmd==="search"?"🔎 Найдено: ":"🛍 Каталог: ")+ps.length+" • "+page+"/"+Math.max(1,Math.ceil(ps.length/8))+"\n"+(ps.slice((page-1)*8,page*8).map(p=>p.id+" — "+p.name+" · "+amount(p.price)+"\n/product "+p.id).join("\n")||"Пока ничего нет.")+"\n"+(cmd==="catalog"?"/catalog "+(page+1):"/search "+(query||"")+" | "+(page+1))+"\n/cart",inline(...ps.slice((page-1)*8,page*8).map(p=>[p.name+" · "+amount(p.price),"/product "+p.id]),["Корзина","/cart"]));return true;
  }
  if(cmd==="product"){
   const p=(await catalog(db)).find(p=>p.id===arg);
   if(!p){await send("Товар недоступен. /catalog");return true}
   const text=p.name+"\n"+amount(p.price)+"\n"+p.description+"\nМаксимум "+p.lim+" в заявке.\n/add "+p.id+" — в корзину.";
   if(p.photo){try{await tg(env,"sendPhoto",{chat_id:m.chat.id,photo:p.photo,caption:text,reply_markup:inline(["В корзину","/add "+p.id],["Корзина","/cart"],["Каталог","/catalog"])});return true}catch{}}
   await send(text,inline(["В корзину","/add "+p.id],["Корзина","/cart"],["Каталог","/catalog"]));return true
  }
  if(["cart","add","sub","clear","checkout"].includes(cmd)){
   const row=await cartRow(db,uid),state=row.state,products=await catalog(db);
   let lines=cartLines(products,state.items);
   if(cmd==="cart"){await send(cartText(lines),inline(...lines.slice(0,20).map(x=>["− "+(x.p?.name||x.id),"/sub "+x.id]),["Оформить заявку","/checkout"],["Очистить","/clear"],["Каталог","/catalog"]));return true}
   if(cmd==="checkout"){
    if(!lines.length||lines.some(x=>!x.p||x.qty>x.p.lim)){await send(cartText(lines));return true}
    const items=snapshot(lines),ticket=nonce(),total=items.reduce((a,x)=>a+x.qty*x.price,0);
    state.ticket={token:ticket,items,expires:now()+600};
    if(!await saveCart(db,uid,row,state)){await send("Корзина изменилась. Повтори /checkout.");return true}
    await send("Итого: "+amount(total)+". Согласен передать Telegram ID и состав заявки владельцу? Деньги не списываются.\n/order_confirm "+ticket+"\nПодтверждение действует 10 минут.",inline(["Подтвердить заявку","/order_confirm "+ticket],["Назад","/cart"]));return true
   }
   const eid=Number.isSafeInteger(updateId)?String(updateId):null;
   if(eid&&state.recent.includes(eid)){await send(cartText(lines));return true}
   if(cmd==="clear")state.items={};
   else{
    if(!validPid(arg)){await send("Формат: /"+cmd+" ID");return true}
    const p=products.find(x=>x.id===arg),current=state.items[arg]||0;
    if(cmd==="add"){
     if(!p||current>=p.lim||(!current&&Object.keys(state.items).length>=MAX_ITEMS)){await send("Товар недоступен или достигнут лимит.");return true}
     state.items[arg]=current+1;
    }else if(current>1)state.items[arg]=current-1;
    else delete state.items[arg];
   }
   state.ticket=null;if(eid)state.recent=[...state.recent,eid].slice(-256);
   if(!await saveCart(db,uid,row,state)){await send("Корзина изменилась. Повтори команду.");return true}
   await send(cartText(cartLines(products,state.items))+"\nДанные корзины сохраняются; /privacy.",inline(["Корзина","/cart"],["Оформить заявку","/checkout"],["Каталог","/catalog"]));return true
  }
  if(cmd==="order_confirm"){
    if(!/^[a-f0-9]{32}$/.test(arg)){await send("Открой /checkout.");return true}
    const existing=await first(db,"SELECT * FROM ch4_orders WHERE ticket=? AND uid=?",arg,uid);
    if(existing){await send("Заявка уже сохранена.\n"+orderText(existing));return true}
    const row=await cartRow(db,uid),t=row.state.ticket;
    const lines=cartLines(await catalog(db),row.state.items);
    if(!t||t.token!==arg||t.expires<now()||!lines.length||lines.some(x=>!x.p||x.qty>x.p.lim)||signature(snapshot(lines))!==signature(t.items)){
      await send("Подтверждение устарело. Открой /cart и /checkout.");return true;
    }
    const total=t.items.reduce((a,x)=>a+x.qty*x.price,0),empty={...row.state,items:{},ticket:null};
    const guards=t.items.map(()=> " AND EXISTS(SELECT 1 FROM ch4_products WHERE id=? AND active=1 AND price=? AND name=? AND lim>=?)").join("");
    const guardValues=t.items.flatMap(x=>[x.id,x.price,x.name,x.qty]);
    const result=await db.batch([
     params(db,"INSERT OR IGNORE INTO ch4_orders(uid,ticket,items,total,created) SELECT ?,?,?,?,? FROM ch4_carts WHERE uid=? AND rev=?"+guards,uid,arg,JSON.stringify(t.items),total,now(),uid,row.rev,...guardValues),
     params(db,"UPDATE ch4_carts SET rev=rev+1,payload=? WHERE uid=? AND rev=? AND EXISTS(SELECT 1 FROM ch4_orders WHERE ticket=? AND uid=?)",JSON.stringify(empty),uid,row.rev,arg,uid)
    ]);
    const order=await first(db,"SELECT * FROM ch4_orders WHERE ticket=? AND uid=?",arg,uid);
    if(!order){await send("Корзина или цены изменились. Повтори оформление.");return true}
    const alert=changed(result[0])?await notify("🔔 Новая заявка.\n"+orderText(order)+"\nКлиент ID "+uid):true;
    await send("✅ Заявка сохранена. "+(alert?"":"Уведомление владельцу не подтверждено. ")+"\n"+orderText(order),shopMenu);return true
  }
  if(cmd==="myorders"||cmd==="orders"){
    const rows=cmd==="orders"?await all(db,"SELECT * FROM ch4_orders ORDER BY id DESC LIMIT 10"):await all(db,"SELECT * FROM ch4_orders WHERE uid=? ORDER BY id DESC LIMIT 10",uid);
    await send((cmd==="orders"?"Заявки магазина:":"Мои заявки:")+"\n"+(rows.map(o=>"#"+o.id+" • "+status[o.status]+" · "+amount(o.total)+(cmd==="orders"?" • ID "+o.uid:"")+"\n/order "+o.id).join("\n")||"Пока нет."));return true
  }
  if(cmd==="order"){
    const n=integer(arg,1,2147483647),o=n?(uid===owner?await first(db,"SELECT * FROM ch4_orders WHERE id=?",n):await first(db,"SELECT * FROM ch4_orders WHERE id=? AND uid=?",n,uid)):null;
    await send(o?orderText(o):"Заявка не найдена.");return true
  }
  if(cmd==="commerce_admin"){
   await send("Управление\n/product_set ID | название | цена | лимит | описание\n/product_hide ID · /product_show ID\nФото: отправь с подписью /product_photo ID\n/orders · /order_state ID accepted/done/cancelled\n/order_reply ID текст\n/shop_stats 7/30/all\n/slot_add YYYY-MM-DD HH:MM | минуты | услуга | цена\n/slot_hide ID · /bookings · /booking_cancel ID",adminMenu);return true
  }
  if(cmd==="product_set"){
   const [id,name,priceText,limitText,description,...rest]=arg.split("|").map(s=>s.trim()),price=integer(priceText,1,10000000),lim=integer(limitText,1,20);
   if(rest.length||!validPid(id)||!textOK(name,48)||price===null||lim===null||!textOK(description,400)){
      await send("Формат: /product_set ID | название | цена | лимит 1–20 | описание");return true
   }
   const result=await run(db,"INSERT INTO ch4_products(id,name,price,description,lim) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM ch4_products WHERE id=?) OR (SELECT COUNT(*) FROM ch4_products)<100 ON CONFLICT(id) DO UPDATE SET name=excluded.name,price=excluded.price,description=excluded.description,lim=excluded.lim",id,name,price,description,lim,id);
   await send(changed(result)?"✅ Товар сохранён.":"Лимит 100 товаров.");return true
  }
  if(["product_hide","product_show","product_photo"].includes(cmd)){
   let r;
   if(cmd==="product_photo"){
    const photo=Array.isArray(m.photo)?m.photo.at(-1)?.file_id:"";
    if(!photo||typeof photo!=="string"||photo.length>512){await send("Отправь фото с подписью /product_photo ID.");return true}
    r=await run(db,"UPDATE ch4_products SET photo=? WHERE id=?",photo,arg);
   }else r=await run(db,"UPDATE ch4_products SET active=? WHERE id=?",cmd==="product_show"?1:0,arg);
   await send(changed(r)?"✅ Изменено.":"Товар не найден.");return true
  }
  if(cmd==="order_state"){
   const [id,next]=arg.split(/\s+/),n=integer(id,1,2147483647),o=n?await first(db,"SELECT * FROM ch4_orders WHERE id=?",n):null;
   if(!o||!transition[o.status]?.includes(next)){await send("Недопустимый статус.");return true}
   if(!changed(await run(db,"UPDATE ch4_orders SET status=? WHERE id=? AND status=?",next,n,o.status))){await send("Статус изменился, проверь /orders.");return true}
   const ok=await notify("Статус заявки №"+n+": "+status[next],o.uid);
   await send("✅ Статус сохранён."+(ok?"":" Уведомление не подтверждено."));return true
  }
  if(cmd==="order_reply"){
   const match=arg.match(/^([0-9]+)\s+([\s\S]+)$/),n=integer(match?.[1],1,2147483647),t=match?.[2];
   const o=n&&t?.length<=2800?await first(db,"SELECT uid FROM ch4_orders WHERE id=?",n):null;
   if(!o){await send("Формат: /order_reply ID текст до 2800 символов.");return true}
   const ok=await notify("Сообщение по заявке №"+n+":\n"+t,o.uid);
   await send(ok?"Telegram принял сообщение (прочтение не подтверждено).":"Отправка не подтверждена. Перед повтором уточни получение.");return true
  }
  if(cmd==="shop_stats"){
   const days=arg==="all"?null:arg==="30"?30:7,after=days?now()-days*86400:0;
   const rows=await all(db,"SELECT status,COUNT(*) n,SUM(total) total FROM ch4_orders WHERE created>=? GROUP BY status",after);
   await send("Сводка заявок • "+(days?days+" суток":"всё время")+"\n"+Object.keys(status).map(k=>{const r=rows.find(x=>x.status===k);return status[k]+": "+(r?.n||0)+" · "+amount(r?.total||0)}).join("\n")+"\nСуммы заявок, а не выручка.");return true
  }
  if(cmd==="slot_add"){
   const [date,duration,name,priceText,...rest]=arg.split("|").map(s=>s.trim()),start=parseDate(date||""),dur=integer(duration,15,480),price=integer(priceText,0,10000000);
   if(rest.length||start===null||start<=now()||start>now()+180*86400||dur===null||!textOK(name,80)||price===null){await send("Формат: /slot_add YYYY-MM-DD HH:MM | минуты 15–480 | услуга | цена. Время МСК, до 180 дней.");return true}
   const finish=start+dur*60;
   const r=await run(db,"INSERT INTO ch4_slots(start,finish,name,price) SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM ch4_slots WHERE active=1 AND start<? AND finish>?) AND (SELECT COUNT(*) FROM ch4_slots WHERE active=1 AND start>?)<500",start,finish,name,price,finish,start,now());
   await send(changed(r)?"✅ Интервал добавлен.":"Время пересекается с существующим интервалом или достигнут лимит.");return true
  }
  if(cmd==="slots"){
   const slots=await all(db,"SELECT * FROM ch4_slots WHERE active=1 AND uid IS NULL AND start>? ORDER BY start LIMIT 12",now());
   await send("Свободные интервалы (МСК)\n"+(slots.map(x=>"#"+x.id+" • "+sdate(x.start)+"–"+sdate(x.finish).slice(11,16)+" • "+x.name+" · "+amount(x.price)+"\n/book "+x.id).join("\n")||"Пока нет свободного времени."),inline(...slots.map(x=>[sdate(x.start)+" • "+x.name.slice(0,30),"/book "+x.id]),["Мои записи","/mybooking"]));return true
  }
  if(cmd==="book"){
   const id=integer(arg,1,2147483647),slot=id?await first(db,"SELECT * FROM ch4_slots WHERE id=? AND active=1 AND uid IS NULL AND start>?",id,now()):null;
   if(!slot){await send("Интервал недоступен. /slots");return true}
   const token=nonce();
   await db.batch([params(db,"DELETE FROM ch4_booking_tickets WHERE expires<? OR (uid=? AND used=0)",now(),uid),params(db,"INSERT INTO ch4_booking_tickets(token,uid,slot,expires) VALUES(?,?,?,?)",token,uid,id,now()+600)]);
   await send("Подтверди запись: "+slot.name+" • "+sdate(slot.start)+" • "+amount(slot.price)+". Telegram ID и время увидит владелец; оплата не списывается.\n/book_confirm "+token+"\nДействует 10 минут.",inline(["Подтвердить запись","/book_confirm "+token],["Другое время","/slots"]));return true
  }
  if(cmd==="book_confirm"){
   if(!/^[a-f0-9]{32}$/.test(arg)){await send("Открой /slots.");return true}
   const ticket=await first(db,"SELECT * FROM ch4_booking_tickets WHERE token=? AND uid=?",arg,uid);
   if(!ticket||ticket.expires<now()){await send("Подтверждение устарело. /slots");return true}
   if(ticket.used){const slot=await first(db,"SELECT * FROM ch4_slots WHERE ticket=? AND uid=?",arg,uid);await send(slot?"Запись уже сохранена: "+sdate(slot.start):"Запись больше не активна.");return true}
   const results=await db.batch([
    params(db,"UPDATE ch4_slots SET uid=?,ticket=? WHERE id=? AND active=1 AND uid IS NULL AND start>? AND EXISTS(SELECT 1 FROM ch4_booking_tickets WHERE token=? AND uid=? AND used=0 AND expires>=?)",uid,arg,ticket.slot,now(),arg,uid,now()),
    params(db,"UPDATE ch4_booking_tickets SET used=1 WHERE token=? AND uid=? AND EXISTS(SELECT 1 FROM ch4_slots WHERE ticket=? AND uid=?)",arg,uid,arg,uid)
   ]);
   const slot=await first(db,"SELECT * FROM ch4_slots WHERE ticket=? AND uid=?",arg,uid);
   if(!slot){await send("Этот интервал уже занят. Выбери другой: /slots.");return true}
   const ok=changed(results[0])?await notify("📅 Новая запись #"+slot.id+" • "+sdate(slot.start)+" • "+slot.name+"\nКлиент ID "+uid):true;
   await send("✅ Запись сохранена #"+slot.id+" • "+sdate(slot.start)+"."+(ok?"":" Уведомление владельцу не подтверждено.")+"\n/mybooking",bookMenu);return true
  }
  if(cmd==="mybooking"||cmd==="bookings"){
   const slots=cmd==="bookings"?await all(db,"SELECT * FROM ch4_slots WHERE active=1 AND start>? ORDER BY start LIMIT 20",now()):await all(db,"SELECT * FROM ch4_slots WHERE uid=? AND start>? ORDER BY start LIMIT 20",uid,now());
   await send((cmd==="bookings"?"Расписание:":"Мои будущие записи:")+"\n"+(slots.map(s=>"#"+s.id+" "+sdate(s.start)+" "+s.name+(cmd==="bookings"?" • "+(s.uid?"ID "+s.uid:"свободно"):"\n/cancel_booking "+s.id)).join("\n")||"Пока нет."));return true
  }
  if(["cancel_booking","booking_cancel","slot_hide"].includes(cmd)){
   const id=integer(arg,1,2147483647),slot=id?await first(db,"SELECT * FROM ch4_slots WHERE id=?",id):null;
   if(!slot||slot.start<=now()||!slot.active){await send("Интервал недоступен.");return true}
   if(cmd==="slot_hide"){
     const r=await run(db,"UPDATE ch4_slots SET active=0 WHERE id=? AND uid IS NULL AND active=1",id);
     await send(changed(r)?"Интервал скрыт.":"Интервал занят, сначала отмени запись.");return true
   }
   if(!slot.uid||(cmd==="cancel_booking"&&slot.uid!==uid)){await send("Запись не найдена.");return true}
   const result=await run(db,"UPDATE ch4_slots SET uid=NULL,ticket=NULL WHERE id=? AND uid=? AND ticket=?",id,slot.uid,slot.ticket);
   if(!changed(result)){await send("Запись уже изменилась.");return true}
   const ok=await notify("Запись #"+id+" отменена: "+sdate(slot.start),cmd==="cancel_booking"?owner:slot.uid);
   await send("✅ Запись отменена."+(ok?"":" Уведомление не подтверждено."));return true
  }
 }catch(e){console.warn("Commerce operation failed",e?.name||"Error");await send("Раздел временно недоступен. Не повторяй подтверждение сразу: проверь /myorders или /mybooking.")}
 return true;
}
