import {existsSync,readFileSync} from 'node:fs';
import {resolve,sep} from 'node:path';
import {configFromEnv} from '../src/server.mjs';

const rows=[];
const check=(name,ok,action)=>rows.push({name,ok:Boolean(ok),action});
let config;
try { config=configFromEnv(); } catch { console.error('PUBLIC_URL: нужен корректный HTTPS-адрес, кроме localhost.');process.exit(1); }
const secure=value=>{try{return new URL(value).protocol==='https:';}catch{return false;}};
check('Домен магазина',secure(config.publicUrl),'Выбрать домен, настроить DNS и HTTPS; установить PUBLIC_URL.');
check('Магазин ЮKassa',config.shopId&&config.shopSecret,'Пройти проверку продавца; ввести shopId и ключ в приватное окружение.');
check('Почта отправителя',config.mailKey&&config.mailFrom,'Подтвердить почтовый домен и настроить транзакционную отправку.');
check('Подпись ссылок',config.signingKey.length>=32,'Создать случайный TOKEN_SIGNING_KEY; хранить отдельно от исходников и резервировать.');
// Документы собирает сайт: terms.html, privacy.html и legal.json с редакцией и признаком черновика.
let legal=null;try{legal=JSON.parse(readFileSync(resolve(config.publicDir,'legal.json'),'utf8'));}catch{}
check('Страницы условий и политики',secure(config.termsUrl)&&secure(config.privacyUrl)&&existsSync(resolve(config.publicDir,'terms.html'))&&existsSync(resolve(config.publicDir,'privacy.html')),'Собрать сайт: в PUBLIC_DIR должны лежать terms.html и privacy.html.');
check('Документы утверждены автором',legal?.draft===false,'Заполнить nfb-site/sources/launch.json (продавец, возврат, хранение данных, почта), прочитать документы, поставить documents_approved: true и пересобрать сайт.');
check('Редакция документов',(config.termsVersion&&config.privacyVersion)||(typeof legal?.version==='string'&&legal.version),'Указать documents_version в nfb-site/sources/launch.json или TERMS_VERSION и PRIVACY_VERSION.');
check('Контакт поддержки',config.supportEmail,'Указать рабочую почту для покупателей.');
for(const id of ['guide','course'])check('Цена списания: '+id,Number.isSafeInteger(config.prices[id])&&config.prices[id]>0,'Подтвердить фиксированную рублёвую сумму в копейках; произвольный курс не выбран.');
for(const file of ['catalog.json','output/cocnfb-learning-repository.zip'])check('Материал: '+file,existsSync(resolve(config.contentDir,file)),'Подготовить актуальный файл в CONTENT_DIR.');
check('Страницы сайта',existsSync(resolve(config.publicDir,'guide.html'))&&existsSync(resolve(config.publicDir,'course.html')),'Подключить PUBLIC_DIR к собранному сайту: python3 scripts/build.py в nfb-site.');
// Уроки: сборка покупателя из nfb-site/members. В открытой папке сайта должны лежать только бесплатные уроки.
let access=null;try{access=JSON.parse(readFileSync(resolve(config.lessonsDir,'access.json'),'utf8')).products;}catch{}
const outside=!(config.lessonsDir+sep).startsWith(config.publicDir+sep);
check('Папка уроков отдельно от сайта',outside,'LESSONS_DIR не должен лежать внутри PUBLIC_DIR.');
check('Список уроков',access,'Собрать уроки: python3 scripts/build.py members в nfb-site; указать LESSONS_DIR.');
check('Оформление кабинета',existsSync(resolve(config.lessonsDir,'shell.html')),'Пересобрать members: в папке должен быть shell.html.');
for(const id of ['guide','course']){
 const item=access?.[id],lessons=item?.lessons||[];
 const missing=lessons.filter(l=>!existsSync(resolve(config.lessonsDir,id,l.slug+'.html'))).map(l=>l.slug);
 check('Уроки: '+id,lessons.length&&!missing.length,lessons.length?'Нет страниц: '+missing.join(', ')+'. Пересобрать members.':'В access.json нет уроков продукта.');
 const lost=(item?.clips||[]).filter(name=>!existsSync(resolve(config.lessonsDir,'assets/clips',name+'.mp4'))&&!existsSync(resolve(config.publicDir,'assets/clips',name+'.mp4')));
 check('Видео к урокам: '+id,item&&!lost.length,'Нет фрагментов: '+lost.slice(0,5).join(', ')+'. Пересобрать members.');
 const open=lessons.filter(l=>!l.free&&existsSync(resolve(config.publicDir,id,l.slug+'.html'))).map(l=>l.slug);
 check('Платные уроки закрыты: '+id,item&&!open.length,'В открытой папке сайта лежат платные уроки: '+open.join(', ')+'. Пересобрать dist и не публиковать full или members.');
}
check('Утверждены материалы',config.releaseApproved,'После авторской проверки установить PRODUCTS_RELEASE_APPROVED=true.');
check('Боевой режим провайдера',!config.expectTest,'Только с боевыми ключами после песочницы: YOOKASSA_EXPECT_TEST=false.');
check('Запуск разрешён',config.liveRequested,'После всех проверок установить PAYMENTS_LIVE_ENABLED=true.');
for(const row of rows)console.log(`${row.ok?'OK':'НУЖНО'} | ${row.name}${row.ok?'':' | '+row.action}`);
console.log('Проверка читает только локальную конфигурацию. Она не отправляет письма, не создаёт платежи, не подтверждает договор и не проверяет DNS.');
console.log('Отдельно подтвердить: банк/география карт, фискализация, местоположение базы, резервное восстановление и проверочная покупка владельцем.');
process.exitCode=rows.every(r=>r.ok)?0:2;
