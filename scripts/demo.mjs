// Локальная проверка покупки от начала до конца — без магазина, ключей и настоящих денег.
// Вместо ЮKassa здесь учебная касса (/demo/pay), вместо почты — список писем (/demo/mail).
// Работает только на этом компьютере: адрес 127.0.0.1, боевой режим выключен, окружение с ключами не читается.
import {rmSync,mkdirSync,existsSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes,randomUUID} from 'node:crypto';
import {configFromEnv,createApp,serve} from '../src/server.mjs';

const here=dirname(fileURLToPath(import.meta.url)),project=resolve(here,'..'),site=resolve(project,'../nfb-site');
const port=/^\d{4,5}$/.test(process.env.PORT||'')?Number(process.env.PORT):8936;
const price=(name,fallback)=>/^[1-9]\d*$/.test(process.env[name]||'')?process.env[name]:fallback;
const database=resolve(project,'data/demo.sqlite');
mkdirSync(dirname(database),{recursive:true});
for(const suffix of ['','-wal','-shm'])rmSync(database+suffix,{force:true});
// Окружение собирается с нуля: настоящие ключи магазина и почты сюда попасть не могут.
const config=configFromEnv({
 PUBLIC_URL:`http://127.0.0.1:${port}`,MARKETING_ORIGIN:`http://localhost:${port}`,
 PUBLIC_DIR:resolve(site,'dist'),LESSONS_DIR:resolve(site,'members'),CONTENT_DIR:resolve(project,'../deliverables/nfb-learning-products-20261112'),
 DATABASE_PATH:database,TOKEN_SIGNING_KEY:randomBytes(32).toString('base64url'),
 PAYMENTS_TEST_ENABLED:'true',YOOKASSA_EXPECT_TEST:'true',PAYMENTS_LIVE_ENABLED:'false',
 SUPPORT_EMAIL:'support@example.test',
 GUIDE_RUB_MINOR:price('GUIDE_RUB_MINOR','10000'),COURSE_RUB_MINOR:price('COURSE_RUB_MINOR','20000'),
});
if(!existsSync(resolve(config.publicDir,'guide.html'))||!existsSync(resolve(config.lessonsDir,'access.json'))){console.error('Сначала собери сайт: python3 scripts/build.py в папке nfb-site.');process.exit(1);}

const escape=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const rub=minor=>new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB'}).format(minor/100);
const payments=new Map(),letters=[];
const provider={
 async create(order,returnUrl){const id=`demo-${randomUUID()}`;payments.set(id,{status:'pending',returnUrl,amount:order.amount_minor,product:order.product_id,email:order.email});return {paymentId:id,checkoutUrl:`${config.publicUrl}/demo/pay?id=${id}`};},
 async inspect(order){return payments.get(order.provider_payment_id)?.status||'pending';},
 async inspectRefund(){throw Error('В демонстрации возвратов нет.');},
};
const mailer={async send(message){letters.unshift({...message,at:new Date()});return `demo-mail-${letters.length}`;}};
const app=createApp(config,{provider,mailer});

const page=(title,body,status=200)=>new Response(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${escape(title)} — проверка cocnfb</title><link rel="stylesheet" href="/assets/style.css"><style>.demo-letter{background:#fff;border:3px solid var(--ink);border-radius:18px;padding:20px 24px;margin:0 0 20px}.demo-letter h1{font-size:24px;margin:.4em 0}.demo-meta{font-size:14px;opacity:.7;margin:0 0 8px}.demo-actions{display:flex;gap:12px;flex-wrap:wrap;margin-top:24px}.demo-actions form{margin:0}</style></head><body class="page-account"><main id="main">${body}</main></body></html>`,{status,headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}});
const hero=(sticker,title,inner)=>`<section class="page-hero band band-yellow"><div class="wrap"><p class="sticker">${escape(sticker)}</p><h1>${escape(title)}</h1>${inner}</div></section>`;
const names={guide:'Гайд',course:'Курс'};

async function handle(request){
 const url=new URL(request.url);
 if(url.pathname==='/demo/pay'&&request.method==='GET'){
  const id=url.searchParams.get('id'),payment=payments.get(id);
  if(!payment)return page('Платёж не найден',hero('Учебная касса','Платёж не найден','<p class="lead">Сервер проверки перезапускался. Начни покупку заново со страницы гайда или курса.</p>'),404);
  if(payment.status!=='pending')return new Response(null,{status:303,headers:{Location:payment.returnUrl}});
  const button=(action,label,cls)=>`<form method="POST" action="/demo/pay"><input type="hidden" name="id" value="${escape(id)}"><input type="hidden" name="action" value="${action}"><button class="btn ${cls} btn-big">${label}</button></form>`;
  return page('Учебная касса',hero('Учебная касса',`${names[payment.product]||'Покупка'}: ${rub(payment.amount)}`,`<p class="lead">Это замена платёжной страницы для проверки на своём компьютере. Карта не нужна, деньги не списываются. На настоящем сайте здесь будет страница ЮKassa.</p><p>Почта из заказа: <b>${escape(payment.email)}</b></p><div class="demo-actions">${button('pay','Оплатить (тест)','btn-ink')}${button('cancel','Отказаться','btn-white')}</div>`));
 }
 if(url.pathname==='/demo/pay'&&request.method==='POST'){
  const form=await request.formData(),id=String(form.get('id')||''),payment=payments.get(id);
  if(!payment)return page('Платёж не найден',hero('Учебная касса','Платёж не найден','<p class="lead">Начни покупку заново.</p>'),404);
  if(payment.status==='pending'){
   payment.status=form.get('action')==='pay'?'paid':'canceled';
   // Как у настоящей кассы: сначала уведомление серверу, потом возврат покупателя на сайт.
   await app.handle(new Request(`${config.publicUrl}/webhooks/yookassa`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'notification',event:payment.status==='paid'?'payment.succeeded':'payment.canceled',object:{id}})}));
   await app.drainOutbox();
  }
  return new Response(null,{status:303,headers:{Location:payment.returnUrl}});
 }
 if(url.pathname==='/demo/mail'&&request.method==='GET'){
  const list=letters.map(l=>`<article class="demo-letter"><p class="demo-meta">Кому: ${escape(l.to)} · ${escape(l.at.toLocaleTimeString('ru-RU'))} · Тема: ${escape(l.subject)}</p>${l.html}</article>`).join('')||'<p class="note">Писем пока нет. Они появятся после тестовой оплаты или запроса ссылки для входа.</p>';
  return page('Письма',`${hero('Вместо почты','Письма покупателю','<p class="lead">В проверке письма никуда не уходят — они складываются сюда. Ссылки в них рабочие.</p>')}<section class="section section-tight"><div class="wrap narrow">${list}<p class="actions"><a class="btn btn-white" href="/demo/mail">Обновить</a> <a class="btn btn-white" href="/guide.html#purchase">К гайду</a> <a class="btn btn-white" href="/course.html#purchase">К курсу</a></p></div></section>`);
 }
 return app.handle(request);
}

const server=serve(handle,config);
const timer=setInterval(()=>void app.drainOutbox(),2000);timer.unref();
server.listen(port,'127.0.0.1',()=>{
 const state=app.readiness();
 console.log(`Проверка покупки: ${config.publicUrl}  (оплата: ${state.test?'тестовая':'выключена'})`);
 console.log(`Гайд:   ${config.publicUrl}/guide.html#purchase   — ${rub(config.prices.guide)} (учебная цена)`);
 console.log(`Курс:   ${config.publicUrl}/course.html#purchase  — ${rub(config.prices.course)} (учебная цена)`);
 console.log(`Письма: ${config.publicUrl}/demo/mail`);
 console.log('Настоящие деньги не списываются, письма никуда не отправляются. Остановить: Ctrl+C.');
});
const stop=()=>{clearInterval(timer);server.close(()=>{app.store.close();process.exit(0);});};process.on('SIGINT',stop);process.on('SIGTERM',stop);
