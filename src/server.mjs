import http from 'node:http';
import {readFileSync,existsSync,realpathSync,statSync} from 'node:fs';
import {resolve,extname,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHmac,timingSafeEqual} from 'node:crypto';
import {Store,hash} from './store.mjs';
import {YooKassa,ResendMailer} from './providers.mjs';
const LOOPBACK=new Set(['127.0.0.1','localhost','[::1]']);
const escape=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const email=value=>{if(typeof value!=='string')return null;const v=value.trim().toLowerCase();return v.length<=254&&/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v)?v:null;};
const goodSecret=value=>typeof value==='string'&&value.length>=32;
export function configFromEnv(env=process.env){
 const publicUrl=new URL(env.PUBLIC_URL||'http://127.0.0.1:8936');
 if(publicUrl.protocol!=='https:'&&!LOOPBACK.has(publicUrl.hostname))throw Error('PUBLIC_URL must use HTTPS.');
 const price=name=>/^\d+$/.test(env[name]||'')?Number(env[name]):null;
 return {publicUrl:publicUrl.origin,marketingOrigin:env.MARKETING_ORIGIN||publicUrl.origin,publicDir:resolve(env.PUBLIC_DIR||'../nfb-site/dist'),lessonsDir:resolve(env.LESSONS_DIR||'../nfb-site/members'),contentDir:resolve(env.CONTENT_DIR||'../deliverables/nfb-learning-products-20261112'),databasePath:resolve(env.DATABASE_PATH||'./data/commerce.sqlite'),signingKey:env.TOKEN_SIGNING_KEY||'',liveRequested:env.PAYMENTS_LIVE_ENABLED==='true',testRequested:env.PAYMENTS_TEST_ENABLED==='true'&&LOOPBACK.has(publicUrl.hostname),releaseApproved:env.PRODUCTS_RELEASE_APPROVED==='true',termsUrl:env.TERMS_URL||`${publicUrl.origin}/terms.html`,privacyUrl:env.PRIVACY_URL||`${publicUrl.origin}/privacy.html`,termsVersion:env.TERMS_VERSION||'',privacyVersion:env.PRIVACY_VERSION||'',supportEmail:email(env.SUPPORT_EMAIL),shopId:env.YOOKASSA_SHOP_ID||'',shopSecret:env.YOOKASSA_SECRET_KEY||'',expectTest:env.YOOKASSA_EXPECT_TEST!=='false',mailKey:env.RESEND_API_KEY||'',mailFrom:env.MAIL_FROM||'',prices:{guide:price('GUIDE_RUB_MINOR'),course:price('COURSE_RUB_MINOR')}};
}
export function createApp(config,{store=new Store(config.databasePath),provider,mailer}={}){
 const catalog=JSON.parse(readFileSync(resolve(config.contentDir,'catalog.json'),'utf8')).products;
 const products=Object.fromEntries(catalog.map(p=>[p.id,p]));
 provider ||= config.shopId&&config.shopSecret?new YooKassa({shopId:config.shopId,secret:config.shopSecret,expectTest:config.expectTest}):null;
 mailer ||= config.mailKey&&config.mailFrom?new ResendMailer({apiKey:config.mailKey,from:config.mailFrom}):null;
 store.recoverMail();
 const token=order=>`${order.id}.${createHmac('sha256',config.signingKey).update(`${order.id}|${order.email}|${order.created_ms}`).digest('base64url')}`;
 function fromToken(value){if(!goodSecret(config.signingKey)||typeof value!=='string'||value.length>160)return null;const id=value.split('.')[0];if(!/^[a-f0-9-]{36}$/.test(id))return null;const order=store.order(id);if(!order)return null;const expected=Buffer.from(token(order)),received=Buffer.from(value);return expected.length===received.length&&timingSafeEqual(expected,received)?order:null;}
 const allowedOrigin=request=>[config.publicUrl,config.marketingOrigin].includes(request.headers.get('origin'));
 const failures=new Map();
 function limit(key,max=12){const now=Date.now(),bucket=failures.get(key);if(!bucket||bucket.until<now){failures.set(key,{count:1,until:now+15*60000});if(failures.size>3000){for(const [k,v] of failures)if(v.until<now)failures.delete(k);if(failures.size>5000)failures.delete(failures.keys().next().value);}return true;}bucket.count++;return bucket.count<=max;}
 const https=value=>{try{return new URL(value).protocol==='https:';}catch{return false;}};
 // legal.json пишет сборка сайта: редакция условий и признак черновика. Пока документы — черновик, настоящая оплата закрыта.
 let legalSeen=-1,legalValue=null;
 function legal(){try{const file=resolve(config.publicDir,'legal.json'),mtime=statSync(file).mtimeMs;if(mtime!==legalSeen){const raw=JSON.parse(readFileSync(file,'utf8'));legalValue={version:typeof raw.version==='string'?raw.version:'',draft:raw.draft!==false};legalSeen=mtime;}return legalValue;}catch{return null;}}
 const versions=()=>{const fallback=legal()?.version||'';return {terms:config.termsVersion||fallback,privacy:config.privacyVersion||fallback};};
 function readiness(){
  const available=Boolean(provider&&mailer&&goodSecret(config.signingKey)),docs=versions();
  const base=available&&https(config.termsUrl)&&https(config.privacyUrl)&&Boolean(config.supportEmail&&docs.terms&&docs.privacy)&&legal()?.draft!==true;
  const live=base&&config.liveRequested&&config.releaseApproved&&!config.expectTest;
  const test=available&&config.testRequested&&config.expectTest;
  // Продаётся только то, что есть чем выдать: цена задана и в сборке уроков у продукта есть уроки.
  const lessons=manifest()||{};
  const configuredProducts=Object.keys(products).filter(id=>Number.isSafeInteger(config.prices[id])&&config.prices[id]>0&&lessons[id]?.lessons.length);
  return {live:Boolean(live&&configuredProducts.length),test:Boolean(test&&configuredProducts.length),methods:(live||test)&&configuredProducts.length?[{id:'yookassa',label:'Картой и доступными способами ЮKassa',products:configuredProducts}]:[],prices:Object.fromEntries(configuredProducts.map(id=>[id,{amountMinor:config.prices[id],currency:'RUB'}])),termsUrl:config.termsUrl,privacyUrl:config.privacyUrl};
 }
 // Referrer-Policy: same-origin, а не no-referrer: при no-referrer браузер шлёт с формой «Origin: null», и вход с выходом не проходят проверку источника. Наружу адрес страницы всё равно не уходит.
 const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin','Content-Security-Policy':"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"};
 const personal={...headers,'Vary':'Cookie'};
 const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{...headers,'Content-Type':'application/json; charset=utf-8'}});
 // Уроки покупателя — готовые страницы из сборки nfb-site/members. access.json перечисляет, что и по какому товару можно отдавать.
 const lessonsDir=config.lessonsDir?resolve(config.lessonsDir):null;
 if(lessonsDir&&(lessonsDir===config.publicDir||lessonsDir.startsWith(config.publicDir+sep)))throw Error('LESSONS_DIR must stay outside PUBLIC_DIR.');
 const SLUG=/^[0-9]{2}-[a-z0-9-]{1,60}$/,CLIP=/^[a-z0-9][a-z0-9_-]{0,80}$/;
 function cached(name,parse){let seen=-1,value=null;return()=>{if(!lessonsDir)return null;try{const file=resolve(lessonsDir,name),mtime=statSync(file).mtimeMs;if(mtime!==seen){value=parse(readFileSync(file,'utf8'));seen=mtime;}return value;}catch{return null;}};}
 const manifest=cached('access.json',raw=>{const source=JSON.parse(raw).products||{},value={};for(const id of Object.keys(products)){const item=source[id];if(!item||!Array.isArray(item.lessons))continue;value[id]={lessons:item.lessons.filter(l=>l&&SLUG.test(l.slug)&&typeof l.title==='string'),clips:new Set((item.clips||[]).filter(c=>CLIP.test(c)))};}return value;});
 const shell=cached('shell.html',raw=>raw.includes('%BODY%')?raw:null);
 const plainShell='<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>%TITLE% — cocnfb</title><link rel="stylesheet" href="/assets/style.css"></head><body class="page-account"><main id="main">%BODY%</main></body></html>';
 const html=(body,{status=200,title='Мои материалы'}={})=>new Response((shell()||plainShell).replace('%TITLE%',()=>escape(title)).replace('%BODY%',()=>body),{status,headers:{...personal,'Content-Type':'text/html; charset=utf-8'}});
 const hero=(sticker,title,inner,tone='sky')=>`<section class="page-hero band band-${tone}"><div class="wrap"><p class="sticker">${escape(sticker)}</p><h1>${escape(title)}</h1>${inner}</div></section>`;
 const page=(sticker,title,inner,options={})=>html(hero(sticker,title,inner,options.tone),{title,...options});
 function send(request,file,type,base){
  const size=statSync(file).size,head=request.method==='HEAD',range=type==='video/mp4'?/^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range')||''):null,common={...base,'Content-Type':type,...(type==='video/mp4'?{'Accept-Ranges':'bytes'}:{})};
  if(range&&(range[1]||range[2])){
   const start=range[1]?Number(range[1]):Math.max(0,size-Number(range[2])),end=range[1]&&range[2]?Math.min(Number(range[2]),size-1):size-1;
   if(start>=size||start>end)return new Response(null,{status:416,headers:{...common,'Content-Range':`bytes */${size}`}});
   return new Response(head?null:readFileSync(file).subarray(start,end+1),{status:206,headers:{...common,'Content-Range':`bytes ${start}-${end}/${size}`,'Content-Length':String(end-start+1)}});
  }
  return new Response(head?null:readFileSync(file),{headers:{...common,'Content-Length':String(size)}});
 }
 const message=(to,subject,body)=>({to,subject,html:`<div style="font:17px/1.8 Arial,sans-serif;max-width:640px">${body}<p>cocnfb / NFB</p></div>`,text:body.replace(/<a href="([^"]+)">([\s\S]*?)<\/a>/g,'$2: $1').replace(/<[^>]*>/g,' ')});
 // Товар с delivery "email" открывается ссылкой из письма; остальные — входом в «Мои материалы» по одноразовой ссылке.
 const byLink=id=>products[id]?.delivery==='email';
 const support=config.supportEmail?`<a href="mailto:${escape(config.supportEmail)}">${escape(config.supportEmail)}</a>`:'';
 const helpLine=support?`<p>Вопросы по заказу: ${support}</p>`:'';
 function purchaseMessage(order){
  const title=products[order.product_id].title;
  if(byLink(order.product_id)){const url=`${config.publicUrl}/access/${token(order)}`;return message(order.email,'Твой гайд cocnfb',`<h1>Твой гайд cocnfb</h1><p>Спасибо за покупку. По ссылке открывается «${escape(title)}»: главы, промпты и шаблоны.</p><p><a href="${escape(url)}">Открыть гайд</a></p><p>Сохрани это письмо: ссылка всегда ведёт к актуальной версии. Никому её не пересылай — по ней открывается твоя покупка.</p>${helpLine}`);}
  return message(order.email,'Доступ к курсу cocnfb',`<h1>Курс cocnfb</h1><p>Оплата подтверждена, «${escape(title)}» открыт. Зайди в «Мои материалы» и запроси одноразовую ссылку для входа на эту почту.</p><p><a href="${escape(config.publicUrl)}/account">Открыть «Мои материалы»</a></p>${helpLine}`);
 }
 async function synchronize(order){const status=await provider.inspect(order);if(status==='paid')store.paid(order.id,purchaseMessage(order));else if(status==='canceled')store.canceled(order.id);return store.order(order.id);}
 let reconciling=false,reconcileCursor='';
 async function reconcilePending(){
  if(reconciling||!provider)return {checked:0,failed:0};
  reconciling=true;let checked=0,failed=0;
  try{const batch=store.pending(reconcileCursor,10);for(const order of batch){try{await synchronize(order);checked++;}catch{failed++;}reconcileCursor=order.id;}if(batch.length<10)reconcileCursor='';await drainOutbox();return {checked,failed};}finally{reconciling=false;}
 }
 let draining=false;
 async function drainOutbox(){if(draining||!mailer)return;draining=true;try{for(let i=0;i<10;i++){const job=store.claimMail();if(!job)break;try{const id=await mailer.send(JSON.parse(job.payload),job.id);store.mailSent(job.id,id);}catch{store.mailUncertain(job.id);}}}finally{draining=false;}}
 async function bodyJson(request){const raw=await request.text();if(raw.length>16384)throw Error('body_too_large');const value=JSON.parse(raw);if(!value||typeof value!=='object'||Array.isArray(value))throw new SyntaxError('Expected an object');return value;}
 function session(request){const raw=request.headers.get('cookie')||'';return /(?:^|;\s*)nfb_session=([A-Za-z0-9_-]{40,60})(?:;|$)/.exec(raw)?.[1]||null;}
 function viewer(request){const info=store.sessionInfo(session(request));if(!info)return null;const owned=Object.keys(products).filter(id=>store.grant(info.email,id));return {email:info.email,scope:info.scope,owned,products:info.scope?owned.filter(id=>id===info.scope):owned};}
 const cookie=value=>`nfb_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=1209600${new URL(config.publicUrl).protocol==='https:'?'; Secure':''}`;
 async function route(request){
  const url=new URL(request.url),path=url.pathname;
  if(path==='/healthz'&&request.method==='GET')return json({ok:true,payments:readiness().live?'live':readiness().test?'test':'disabled'});
  if(request.method==='OPTIONS'){if(!allowedOrigin(request))return json({message:'Origin not allowed'},403);return new Response(null,{status:204,headers:{...headers,'Access-Control-Allow-Origin':request.headers.get('origin'),'Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type,Idempotency-Key','Vary':'Origin'}});}
  if(path==='/api/public-config'&&request.method==='GET')return json(readiness());
  if(path==='/assets/site-settings.js')return new Response(`window.NFB_SITE=Object.freeze(${JSON.stringify({commerceOrigin:config.publicUrl})});`,{headers:{...headers,'Content-Type':'text/javascript'}});
  if(path==='/api/checkout'&&request.method==='POST'){
   if(!allowedOrigin(request))return json({message:'Недопустимый источник запроса.'},403);
   if(!readiness().methods.length)return json({message:'Оплата пока не подключена.'},503);
   const input=await bodyJson(request),buyer=email(input.email);
   if(!Object.hasOwn(products,input.productId)||input.provider!=='yookassa'||!buyer||input.consent!==true||Object.keys(input).some(k=>!['productId','provider','email','consent'].includes(k)))return json({message:'Проверьте товар, почту и согласие с условиями.'},400);
   if(!limit(`checkout:${hash(buyer)}`,8))return json({message:'Слишком много попыток. Попробуйте позже.'},429);
   const amount=config.prices[input.productId];if(!Number.isSafeInteger(amount)||amount<=0)return json({message:'Цена в валюте оплаты ещё не настроена.'},503);
   const supplied=request.headers.get('idempotency-key')||randomUUID();if(!/^[a-zA-Z0-9_-]{16,80}$/.test(supplied))return json({message:'Некорректный ключ запроса.'},400);
   const key=hash(supplied),existing=store.idempotent(key);
   if(existing){if(existing.email!==buyer||existing.product_id!==input.productId||existing.provider!==input.provider)return json({message:'Ключ уже используется другим заказом.'},409);if(existing.checkout_url&&existing.status==='pending')return json({checkoutUrl:existing.checkout_url});if(existing.status==='creation_failed'&&Date.now()-existing.created_ms<15*60000){try{const recovered=await provider.create(existing,`${config.publicUrl}/order?token=${token(existing)}`);store.paymentCreated(existing.id,recovered);return json({checkoutUrl:recovered.checkoutUrl});}catch{return json({message:'Платёжный сервис пока не ответил.'},502);}}return json({message:'Заказ уже обрабатывается. Не создавайте повторную оплату.'},409);}
   const order=store.create({id:randomUUID(),product_id:input.productId,email:buyer,provider:'yookassa',amount_minor:amount,currency:'RUB',idempotency_key:key,created_ms:Date.now()});
   const docs=versions();store.consent(order.id,docs.terms||config.termsUrl,docs.privacy||config.privacyUrl);
   try{const result=await provider.create(order,`${config.publicUrl}/order?token=${token(order)}`);store.paymentCreated(order.id,result);return json({checkoutUrl:result.checkoutUrl});}catch{store.creationFailed(order.id);return json({message:'Не удалось создать платёж. Деньги на сайте не списывались.'},502);}
  }
  if(path==='/webhooks/yookassa'&&request.method==='POST'){
   if(!provider)return json({message:'Not configured'},503);
   const input=await bodyJson(request);if(input.type!=='notification'||!input.object?.id)return json({message:'Invalid notification'},400);
   if(input.event==='refund.succeeded'){try{store.refund(await provider.inspectRefund(input.object.id));return json({ok:true});}catch{return json({message:'Refund verification failed'},503);}}
   if(!['payment.succeeded','payment.canceled','payment.waiting_for_capture'].includes(input.event))return json({ok:true});
   const order=store.payment(input.object.id);if(!order)return json({message:'Unknown payment'},404);
   try{await synchronize(order);void drainOutbox();return json({ok:true});}catch{return json({message:'Payment verification failed'},503);}
  }
  if(path==='/api/order/refresh'&&request.method==='POST'){
   if(!allowedOrigin(request))return json({message:'Origin not allowed'},403);const input=await bodyJson(request),order=fromToken(input.token);if(!order)return json({message:'Заказ не найден.'},404);
   if(!limit(`refresh:${order.id}`,50))return json({message:'Попробуйте позже.'},429);
   if(order.status==='pending'){try{await synchronize(order);void drainOutbox();}catch{return json({message:'Не удалось проверить платёж. Доступ ещё не подтверждён.'},502);}}
   const current=store.order(order.id);return json({status:current.status,emailStatus:store.mailStatus(order.id)});
  }
  if(path==='/order'&&request.method==='GET'){
   const order=fromToken(url.searchParams.get('token'));if(!order)return page('Заказ','Заказ не найден','<p class="lead">Проверь ссылку из письма или со страницы оплаты.</p>',{status:404});
   const paid=order.status==='paid',access=paid?(byLink(order.product_id)?`<a class="btn btn-ink btn-big" href="/access/${escape(token(order))}">Открыть гайд</a>`:'<a class="btn btn-ink btn-big" href="/account">Войти в курс</a>'):`<form method="POST" action="/order/check"><input type="hidden" name="token" value="${escape(token(order))}"><button class="btn btn-ink btn-big">Проверить оплату</button></form>`;
   const pending=order.status==='pending',refunded=order.status==='refunded';
   // Отменённый или несостоявшийся платёж: говорим прямо и даём вернуться к покупке, а не «проверяем».
   const retry=['guide','course'].includes(order.product_id)?`<a class="btn btn-ink btn-big" href="/${order.product_id}.html#purchase">Попробовать ещё раз</a>`:'';
   const title=paid?'Оплата подтверждена':pending?'Проверяем оплату':refunded?'Деньги возвращены':'Оплата не прошла';
   const lead=paid?'Материалы открыты. Письмо со ссылкой уходит на почту из заказа.':pending?'Возврат с платёжной страницы сам по себе оплату не подтверждает. Нажми кнопку, когда платёж пройдёт.':refunded?`По этому заказу оформлен возврат, доступ к материалам закрыт.${support?` Вопросы: ${support}.`:''}`:`Этот заказ не оплачен, деньги не списаны. Если списание всё же было, напиши в поддержку${support?`: ${support}`:''}.`;
   return page('Заказ',title,`<p class="lead">${lead}</p><div class="actions">${paid||pending?access:refunded?'':retry}</div>`,{tone:paid?'yellow':'sky'});
  }
  if(path==='/order/check'&&request.method==='POST'){
   if(!allowedOrigin(request))return json({message:'Origin not allowed'},403);const form=await request.formData(),order=fromToken(form.get('token'));if(!order)return json({message:'Not found'},404);if(order.status==='pending'){await synchronize(order);void drainOutbox();}return new Response(null,{status:303,headers:{...headers,Location:`/order?token=${token(order)}`}});
  }
  if(path.startsWith('/access/')&&request.method==='GET'){
   const order=fromToken(path.slice(8));if(!order||order.status!=='paid'||!byLink(order.product_id))return json({message:'Доступ выдаётся только после подтверждённой оплаты.'},403);
   // Ссылка из письма открывает только свой товар. Уже выполненный вход с той же почтой не понижаем.
   const current=store.sessionInfo(session(request));if(current&&current.email===order.email&&(!current.scope||current.scope===order.product_id))return new Response(null,{status:303,headers:{...headers,Location:'/account'}});
   if(!limit(`access:${order.id}`,40))return json({message:'Слишком много попыток. Попробуйте позже.'},429);
   return new Response(null,{status:303,headers:{...headers,Location:'/account','Set-Cookie':cookie(store.session(order.email,order.product_id))}});
  }
  if(path==='/account'&&request.method==='GET'){
   const me=viewer(request),loginForm=(label,button)=>mailer?`<form class="account-form" method="POST" action="/account/link"><label for="email">${label}</label><input id="email" name="email" type="email" required autocomplete="email"><button class="btn btn-ink">${button}</button></form>`:'<p class="note">Отправка писем и вход пока не подключены.</p>';
   if(!me||!me.products.length)return page('Вход','Мои материалы',`<p class="lead">Укажи почту, с которой была покупка. Пришлём одноразовую ссылку для входа.</p>${loginForm('Твоя почта','Получить ссылку')}`,{title:'Вход в материалы'});
   const lessons=manifest()||{},kind=id=>id==='guide'?'Гайд':id==='course'?'Курс':'Материалы';
   const row=(id,l)=>`<li data-lesson="${id}/${l.slug}"${l.extra?' data-extra':''}><a class="program-row" href="/${id}/${l.slug}.html"><span class="program-num">${l.extra?'★':String(l.index).padStart(2,'0')}</span><span class="program-text"><b>${escape(l.title)}</b><span>${escape(l.lead||'')}</span></span><span class="program-meta">${l.time?`<i>${escape(l.time)}</i>`:''}</span></a></li>`;
   const block=id=>{const all=lessons[id]?.lessons||[],main=all.filter(l=>!l.extra),extra=all.filter(l=>l.extra);
    return `<section class="account-product"><p class="sticker">${kind(id)}</p><h2>${escape(products[id].title)}</h2>${all.length?`<ol class="program">${main.map(l=>row(id,l)).join('')}</ol>${extra.length?`<h3>Материалы</h3><ol class="program">${extra.map(l=>row(id,l)).join('')}</ol>`:''}`:`<p class="note">Материалы ещё не выложены на сервер. Напиши в поддержку${support?` (${support})`:''} — откроем.</p>`}${id==='course'?'<div class="actions"><a class="btn btn-white" href="/account/download/repository">Скачать учебный репозиторий</a></div>':''}</section>`;};
   const hidden=me.owned.filter(id=>!me.products.includes(id)),more=hidden.length?`<section class="account-note note note-tip"><p class="note-head"><span class="note-title">На эту почту куплено ещё кое-что</span></p><p>Ссылка из письма о гайде открывает только гайд. Чтобы открыть ${hidden.map(id=>`«${escape(products[id].title)}»`).join(' и ')}, запроси одноразовую ссылку для входа.</p>${loginForm('Почта из заказа','Получить ссылку')}</section>`:'';
   return html(`${hero('Открыто','Мои материалы','<p class="lead">Все твои покупки лежат здесь. Отметки о пройденных уроках хранятся в этом браузере.</p>','yellow')}<section class="section section-tight"><div class="wrap">${me.products.map(block).join('')}${more}<form method="POST" action="/account/logout"><button class="btn btn-white btn-small">Выйти</button></form></div></section>`);
  }
  if(path==='/account/link'&&request.method==='POST'){
   if(!allowedOrigin(request))return json({message:'Origin not allowed'},403);if(!mailer)return json({message:'Email not configured'},503);
   const form=await request.formData(),buyer=email(form.get('email'));if(!buyer)return json({message:'Проверьте почту.'},400);
   if(!limit(`login:${hash(buyer)}`,3))return json({message:'Слишком много попыток. Попробуйте позже.'},429);
   if(store.grants(buyer).some(id=>Object.hasOwn(products,id))){const value=store.login(buyer),link=`${config.publicUrl}/account/verify?token=${value}`;store.queue(`login/${hash(value)}`,message(buyer,'Вход в материалы cocnfb',`<p>Запрошен вход в «Мои материалы» на сайте cocnfb. Если это не ты, просто не открывай ссылку.</p><p><a href="${escape(link)}">Войти</a></p><p>Ссылка одноразовая и действует 10 минут. Это ограничение ссылки, а не срока доступа к материалам.</p>`));void drainOutbox();}
   return page('Вход','Проверь почту','<p class="lead">Если на эту почту есть покупка, придёт ссылка для входа. Она одноразовая и действует 10 минут.</p>');
  }
  if(path==='/account/verify'&&request.method==='GET'){
   const value=url.searchParams.get('token');if(!/^[A-Za-z0-9_-]{40,60}$/.test(value||''))return json({message:'Ссылка недействительна.'},403);
   const buyer=store.consumeLogin(value);if(!buyer)return page('Вход','Ссылка больше не действует','<p class="lead">Она одноразовая и живёт 10 минут.</p><div class="actions"><a class="btn btn-ink btn-big" href="/account">Запросить новую</a></div>',{status:403});
   return new Response(null,{status:303,headers:{...headers,Location:'/account','Set-Cookie':cookie(store.session(buyer))}});
  }
  if(path==='/account/download/repository'&&request.method==='GET'){
   if(!viewer(request)?.products.includes('course'))return json({message:'Требуется подтверждённый доступ к курсу.'},403);
   return new Response(readFileSync(resolve(config.contentDir,'output/cocnfb-learning-repository.zip')),{headers:{...personal,'Content-Type':'application/zip','Content-Disposition':'attachment; filename="cocnfb-learning-repository.zip"'}});
  }
  if(path==='/account/logout'&&request.method==='POST'){if(!allowedOrigin(request))return json({message:'Origin not allowed'},403);store.logout(session(request));return new Response(null,{status:303,headers:{...headers,Location:'/account','Set-Cookie':'nfb_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'}});}
  if(request.method!=='GET'&&request.method!=='HEAD')return json({message:'Not found'},404);
  // Урок по общему адресу сайта: покупателю — полная страница из LESSONS_DIR, остальным — бесплатный пример из PUBLIC_DIR или «после покупки».
  const lessonPath=/^\/([a-z]+)\/([0-9]{2}-[a-z0-9-]{1,60})\.html$/.exec(path);
  if(lessonPath&&Object.hasOwn(products,lessonPath[1])){
   const [,id,slug]=lessonPath,lesson=manifest()?.[id]?.lessons.find(l=>l.slug===slug);
   if(lesson){const file=resolve(lessonsDir,id,`${slug}.html`);if(viewer(request)?.products.includes(id)&&existsSync(file))return send(request,file,'text/html; charset=utf-8',personal);}
   if(!existsSync(resolve(config.publicDir,id,`${slug}.html`))){
    if(!lesson)return json({message:'Not found'},404);
    return page(id==='guide'?'Гайд':'Курс','Материал открыт после покупки',`<p class="lead">«${escape(lesson.title)}» — часть ${id==='guide'?'гайда':'курса'}. Если покупка уже есть, зайди в «Мои материалы».</p><div class="actions"><a class="btn btn-ink btn-big" href="/account">Мои материалы</a><a class="btn btn-white btn-big" href="/${id}.html#purchase">Что внутри и цена</a></div>`,{status:403,tone:'yellow'});
   }
  }
  // Фрагменты роликов из платных уроков: только те, что перечислены в access.json для купленного товара.
  const clipPath=/^\/assets\/clips\/([a-z0-9][a-z0-9_-]{0,80})\.(mp4|jpg)$/.exec(path);
  if(clipPath&&!existsSync(resolve(config.publicDir,'assets/clips',`${clipPath[1]}.${clipPath[2]}`))){
   const [,name,ext]=clipPath,access=manifest(),file=lessonsDir&&resolve(lessonsDir,'assets/clips',`${name}.${ext}`);
   if(access&&viewer(request)?.products.some(id=>access[id]?.clips.has(name))&&existsSync(file))return send(request,file,ext==='mp4'?'video/mp4':'image/jpeg',personal);
   return json({message:'Not found'},404);
  }
  let decoded;try{decoded=decodeURIComponent(path);}catch{return json({message:'Not found'},404);}
  if(decoded.includes('\0')||decoded.split('/').some(p=>p.startsWith('.'))||['/private-content','/src','/data'].some(p=>decoded===p||decoded.startsWith(p+'/')))return json({message:'Not found'},404);
  const file=resolve(config.publicDir,'.'+(decoded==='/'?'/index.html':decoded));if(!file.startsWith(config.publicDir+sep)||!existsSync(file))return json({message:'Not found'},404);
  const real=realpathSync(file);if(!real.startsWith(realpathSync(config.publicDir)+sep)||!statSync(real).isFile())return json({message:'Not found'},404);
  const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.webp':'image/webp','.jpg':'image/jpeg','.png':'image/png','.svg':'image/svg+xml','.ttf':'font/ttf','.mp4':'video/mp4','.txt':'text/plain; charset=utf-8','.xml':'application/xml; charset=utf-8'};if(!types[extname(real)])return json({message:'Not found'},404);
  // Адрес урока отдаёт разное покупателю и гостю, поэтому такую страницу браузер не должен брать из кэша.
  return send(request,real,types[extname(real)],{'X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin',...(lessonPath?{'Cache-Control':'no-store','Vary':'Cookie'}:{})});
 }
 async function handle(request){try{const response=await route(request);if(allowedOrigin(request)){response.headers.set('Access-Control-Allow-Origin',request.headers.get('origin'));if(!/\bOrigin\b/i.test(response.headers.get('vary')||''))response.headers.append('Vary','Origin');}return response;}catch(error){if(error instanceof SyntaxError||error.message==='body_too_large')return json({message:'Некорректный запрос.'},400);return json({message:'Не удалось обработать запрос.'},500);}}
 return {handle,store,readiness,token,fromToken,drainOutbox,reconcilePending};
}
// Общая обвязка HTTP: превращает запрос Node в Request и отдаёт Response. Ей пользуются и боевой запуск, и scripts/demo.mjs.
export function serve(handle,config){
 return http.createServer(async(req,res)=>{
  try{const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>32768){res.writeHead(413);res.end();return;}chunks.push(chunk);}
   const request=new Request(new URL(req.url,config.publicUrl),{method:req.method,headers:req.headers,...(!['GET','HEAD'].includes(req.method)?{body:Buffer.concat(chunks),duplex:'half'}:{})});const response=await handle(request);res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
  }catch{res.writeHead(500);res.end('Request failed');}
 });
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
 const config=configFromEnv(),app=createApp(config),server=serve(app.handle,config);
 const timer=setInterval(()=>void app.drainOutbox(),15000);timer.unref();const reconcileTimer=setInterval(()=>void app.reconcilePending(),60000);reconcileTimer.unref();server.listen(Number(process.env.PORT||8936),process.env.HOST||'127.0.0.1',()=>console.log(`cocnfb commerce: ${config.publicUrl}; payments ${app.readiness().live?'live':app.readiness().test?'test':'disabled'}`));
 const stop=()=>{clearInterval(timer);clearInterval(reconcileTimer);server.close(()=>{app.store.close();process.exit(0);});};process.on('SIGINT',stop);process.on('SIGTERM',stop);
}
