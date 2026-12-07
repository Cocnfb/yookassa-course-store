import {DatabaseSync,backup} from 'node:sqlite';
import {existsSync,mkdirSync,chmodSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {configFromEnv,createApp} from '../src/server.mjs';

const config=configFromEnv();
const [command,target]=process.argv.slice(2);
if(command==='backup'){
 if(!target||!existsSync(config.databasePath))throw Error('Нужна существующая база и новый путь: operations.mjs backup /private/path/backup.sqlite');
 const destination=resolve(target);if(existsSync(destination)||destination===config.databasePath)throw Error('Путь резервной копии должен быть новым.');
 mkdirSync(dirname(destination),{recursive:true,mode:0o700});
 const source=new DatabaseSync(config.databasePath,{readOnly:true});
 try {await backup(source,destination);chmodSync(destination,0o600);const copy=new DatabaseSync(destination,{readOnly:true});try{if(copy.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')throw Error('Backup integrity check failed');}finally{copy.close();}console.log('Резервная копия создана и проверена.');}finally{source.close();}
}else if(command==='status'){
 if(!existsSync(config.databasePath))throw Error('Рабочая база ещё не создана.');
 const db=new DatabaseSync(config.databasePath,{readOnly:true});
 try{console.log(JSON.stringify({orders:db.prepare('SELECT status,COUNT(*) AS count FROM orders GROUP BY status').all(),mail:db.prepare('SELECT status,COUNT(*) AS count FROM outbox GROUP BY status').all()},null,2));}finally{db.close();}
}else if(command==='reconcile'){
 if(!config.shopId||!config.shopSecret)throw Error('Провайдер не настроен.');
 const app=createApp(config);try{console.log(await app.reconcilePending());}finally{app.store.close();}
}else{
 console.error('Команды: status | backup /new/private/path.sqlite | reconcile');process.exitCode=1;
}
