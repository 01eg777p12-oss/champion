const BASE="https://champion-bot.01eg777p12.workers.dev";
const MODEL="@cf/google/gemma-4-26b-a4b-it";
const plain=(text,status=200)=>new Response(text,{status,headers:{"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store"}});
async function tg(env,method,body){
 const res=await fetch("https://api.telegram.org/bot"+env.BOT_TOKEN+"/"+method,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
 const data=await res.json();if(!res.ok||!data.ok)throw Error("Telegram API rejected");return data.result;
}
function extractAnswer(result){
 const candidates=[result,result?.result,result?.response,result?.result?.response];
 for(const item of candidates){
 const options=[typeof item==="string"?item:null,item?.choices?.[0]?.message?.content,item?.response,item?.output_text];
 for(const value of options){
 if(typeof value==="string"&&value.trim())return value.trim();
 if(Array.isArray(value)){const t=value.filter(x=>x?.type==="text"||x?.type==="output_text").map(x=>typeof x.text==="string"?x.text:"").join("").trim();if(t)return t;}
 }
 }
 return "";
}
async function reply(env,m){
 const text=(m.text||"").trim();let answer;
 if(/^\/(start|help)(?:\s|$)/.test(text)){
 answer="🏆 Чемпион AI — фитнес-тренер.\n\nЗадай вопрос о тренировках, питании или восстановлении. Пока бот не хранит историю. Текст вопросов передаётся Cloudflare AI; не отправляй конфиденциальную информацию.";
 }else if(!text){answer="Пока поддерживаются только текстовые сообщения."}
 else{try{
 const result=await env.AI.run(MODEL,{messages:[{role:"system",content:"Ты Чемпион AI. Отвечай на русском, помогай с фитнесом здоровым взрослым. Не выдумывай данные пользователя, не обещай хранение истории. Уточняй опыт, цели и ограничения. Не ставь диагнозы, не рекомендуй экстремальные диеты и опасные нагрузки."},{role:"user",content:text.slice(0,2000)}],max_completion_tokens:1000,chat_template_kwargs:{enable_thinking:false},stream:false});
 const output=extractAnswer(result);
 if(!output)console.warn("AI empty output",JSON.stringify({keys:Object.keys(result||{}),finish:result?.choices?.[0]?.finish_reason??result?.result?.choices?.[0]?.finish_reason??null}));
 answer=output||"Нейросеть вернула пустой ответ. Попробуй ещё раз (AI 0.2).";
 }catch(e){console.warn("AI request failed",String(e?.name||"Error"),typeof e?.code==="number"?e.code:"");answer="ИИ временно недоступен. Возможна ошибка сервиса или исчерпание бесплатной квоты (AI 0.2)."}}
 await tg(env,"sendMessage",{chat_id:m.chat.id,text:answer.slice(0,4000)});
}
export default {async fetch(request,env,ctx){
 const path=new URL(request.url).pathname;
 if(path==="/setup"){
 if(request.method==="GET")return new Response('<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><h1>Чемпион AI</h1><form method="post"><label>WEBHOOK_SECRET <input type="password" name="secret" required autocomplete="off"></label><button>Подключить Telegram</button></form></html>',{headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Content-Security-Policy":"default-src \'none\'; form-action \'self\'; frame-ancestors \'none\'","Referrer-Policy":"no-referrer"}});
 if(request.method!=="POST")return plain("Method not allowed",405);
 if(!env.WEBHOOK_SECRET||!env.BOT_TOKEN)return plain("Не настроены секреты",503);
 try{const form=await request.formData();if(form.get("secret")!==env.WEBHOOK_SECRET)return plain("Неверный секрет",403);
 await tg(env,"setWebhook",{url:BASE+"/webhook",secret_token:env.WEBHOOK_SECRET,allowed_updates:["message"],max_connections:1});
 return plain("Telegram успешно подключён!");
 }catch{return plain("Не удалось подключить Telegram. Проверь токен и секрет.",502);}
 }
 if(path!=="/webhook")return plain("Champion AI 0.2 is online");
 if(request.method!=="POST"||!env.WEBHOOK_SECRET||request.headers.get("X-Telegram-Bot-Api-Secret-Token")!==env.WEBHOOK_SECRET)return plain("Forbidden",403);
 if(!env.BOT_TOKEN)return plain("Not configured",503);
 let update;try{update=await request.json()}catch{return plain("Bad request",400)}
 const m=update.message;if(!m||m.chat?.type!=="private"||m.from?.is_bot)return plain("OK");
 ctx.waitUntil(reply(env,m).catch(()=>{}));return plain("OK");
}};
