import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes} from 'node:crypto';
import {mkdirSync,chmodSync} from 'node:fs';
import {dirname} from 'node:path';
export const hash=value=>createHash('sha256').update(value).digest('hex');
export const secretToken=()=>randomBytes(32).toString('base64url');
export class Store{
 constructor(path=':memory:'){
  if(path!==':memory:')mkdirSync(dirname(path),{recursive:true,mode:0o700});
  this.db=new DatabaseSync(path);if(path!==':memory:')chmodSync(path,0o600);
  this.db.exec(`PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON;PRAGMA busy_timeout=3000;
   CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,product_id TEXT NOT NULL,email TEXT NOT NULL,provider TEXT NOT NULL,amount_minor INTEGER NOT NULL CHECK(amount_minor>0),currency TEXT NOT NULL,status TEXT NOT NULL,provider_payment_id TEXT UNIQUE,checkout_url TEXT,idempotency_key TEXT UNIQUE NOT NULL,created_ms INTEGER NOT NULL,paid_ms INTEGER);
   CREATE INDEX IF NOT EXISTS orders_email ON orders(email,status,product_id);
   CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,order_id TEXT,payload TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'queued',created_ms INTEGER NOT NULL,provider_id TEXT,FOREIGN KEY(order_id) REFERENCES orders(id));
   CREATE TABLE IF NOT EXISTS login_tokens(hash TEXT PRIMARY KEY,email TEXT NOT NULL,expires_ms INTEGER NOT NULL,used_ms INTEGER);
   CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,email TEXT NOT NULL,expires_ms INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS refunds(id TEXT PRIMARY KEY,order_id TEXT NOT NULL,amount_minor INTEGER NOT NULL,FOREIGN KEY(order_id) REFERENCES orders(id));
   CREATE TABLE IF NOT EXISTS consents(order_id TEXT PRIMARY KEY,accepted_ms INTEGER NOT NULL,terms_version TEXT NOT NULL,privacy_version TEXT NOT NULL,FOREIGN KEY(order_id) REFERENCES orders(id));`);
  // scope: NULL — вход по одноразовой ссылке, открыто всё купленное; 'guide' — вход по ссылке из письма о гайде, открыт только гайд.
  if(!this.db.prepare('PRAGMA table_info(sessions)').all().some(column=>column.name==='scope'))this.db.exec('ALTER TABLE sessions ADD COLUMN scope TEXT');
 }
 close(){this.db.close();}
 tx(fn){this.db.exec('BEGIN IMMEDIATE');try{const value=fn();this.db.exec('COMMIT');return value;}catch(error){this.db.exec('ROLLBACK');throw error;}}
 order(id){return this.db.prepare('SELECT * FROM orders WHERE id=?').get(id);}
 payment(id){return this.db.prepare('SELECT * FROM orders WHERE provider_payment_id=?').get(id);}
 idempotent(key){return this.db.prepare('SELECT * FROM orders WHERE idempotency_key=?').get(key);}
 create(order){this.db.prepare('INSERT INTO orders(id,product_id,email,provider,amount_minor,currency,status,idempotency_key,created_ms) VALUES(?,?,?,?,?,?,?,?,?)').run(order.id,order.product_id,order.email,order.provider,order.amount_minor,order.currency,'creating',order.idempotency_key,order.created_ms);return this.order(order.id);}
 paymentCreated(id,result){this.db.prepare("UPDATE orders SET provider_payment_id=?,checkout_url=?,status='pending' WHERE id=? AND status IN ('creating','creation_failed')").run(result.paymentId,result.checkoutUrl,id);}
 creationFailed(id){this.db.prepare("UPDATE orders SET status='creation_failed' WHERE id=? AND status='creating'").run(id);}
 paid(id,message){return this.tx(()=>{const order=this.order(id);if(!order||!['pending','creating'].includes(order.status))return false;this.db.prepare("UPDATE orders SET status='paid',paid_ms=? WHERE id=?").run(Date.now(),id);this.queue(`purchase/${id}`,message,id);return true;});}
 canceled(id){this.db.prepare("UPDATE orders SET status='canceled' WHERE id=? AND status='pending'").run(id);}
 consent(id,terms,privacy){this.db.prepare('INSERT OR IGNORE INTO consents(order_id,accepted_ms,terms_version,privacy_version) VALUES(?,?,?,?)').run(id,Date.now(),terms,privacy);}
 pending(afterId='',limit=10){return this.db.prepare("SELECT * FROM orders WHERE status='pending' AND id>? ORDER BY id LIMIT ?").all(afterId,limit);}
 counts(){return {orders:this.db.prepare('SELECT status,COUNT(*) AS count FROM orders GROUP BY status').all(),mail:this.db.prepare('SELECT status,COUNT(*) AS count FROM outbox GROUP BY status').all()};}
 queue(id,message,orderId=null){this.db.prepare('INSERT OR IGNORE INTO outbox(id,order_id,payload,status,created_ms) VALUES(?,?,?,\'queued\',?)').run(id,orderId,JSON.stringify(message),Date.now());}
 claimMail(){return this.tx(()=>{const job=this.db.prepare("SELECT * FROM outbox WHERE status='queued' ORDER BY created_ms LIMIT 1").get();if(!job)return null;if(job.order_id&&this.order(job.order_id)?.status!=='paid'){this.db.prepare("UPDATE outbox SET status='canceled',payload='{}' WHERE id=?").run(job.id);return null;}this.db.prepare("UPDATE outbox SET status='sending' WHERE id=? AND status='queued'").run(job.id);return job;});}
 mailSent(id,providerId){this.db.prepare("UPDATE outbox SET status='sent',provider_id=?,payload='{}' WHERE id=?").run(providerId,id);}
 mailUncertain(id){this.db.prepare("UPDATE outbox SET status='uncertain' WHERE id=?").run(id);}
 mailStatus(orderId){return this.db.prepare('SELECT status FROM outbox WHERE order_id=?').get(orderId)?.status||'not_queued';}
 recoverMail(){this.db.prepare("UPDATE outbox SET status='uncertain' WHERE status='sending'").run();}
 grant(email,product){return Boolean(this.db.prepare("SELECT id FROM orders WHERE email=? AND product_id=? AND status='paid' LIMIT 1").get(email,product));}
 grants(email){return this.db.prepare("SELECT DISTINCT product_id FROM orders WHERE email=? AND status='paid'").all(email).map(row=>row.product_id);}
 refund(refund){return this.tx(()=>{const order=this.payment(refund.paymentId);if(!order||order.currency!==refund.currency||refund.amountMinor<=0||refund.amountMinor>order.amount_minor)throw Error('Refund mismatch');this.db.prepare('INSERT OR IGNORE INTO refunds(id,order_id,amount_minor) VALUES(?,?,?)').run(refund.id,order.id,refund.amountMinor);const sum=this.db.prepare('SELECT COALESCE(SUM(amount_minor),0) AS total FROM refunds WHERE order_id=?').get(order.id).total;if(sum>=order.amount_minor)this.db.prepare("UPDATE orders SET status='refunded' WHERE id=?").run(order.id);return this.order(order.id);});}
 login(email){const token=secretToken();this.db.prepare('INSERT INTO login_tokens(hash,email,expires_ms) VALUES(?,?,?)').run(hash(token),email,Date.now()+10*60*1000);return token;}
 consumeLogin(token){return this.tx(()=>{const row=this.db.prepare('SELECT * FROM login_tokens WHERE hash=?').get(hash(token));if(!row||row.used_ms||row.expires_ms<Date.now()||!this.grants(row.email).length)return null;this.db.prepare('UPDATE login_tokens SET used_ms=? WHERE hash=? AND used_ms IS NULL').run(Date.now(),row.hash);return row.email;});}
 session(email,scope=null){const token=secretToken();this.db.prepare('DELETE FROM sessions WHERE expires_ms<?').run(Date.now());this.db.prepare('INSERT INTO sessions(hash,email,expires_ms,scope) VALUES(?,?,?,?)').run(hash(token),email,Date.now()+14*24*60*60*1000,scope);return token;}
 sessionInfo(token){if(!token)return null;const row=this.db.prepare('SELECT email,scope FROM sessions WHERE hash=? AND expires_ms>?').get(hash(token),Date.now());return row?{email:row.email,scope:row.scope||null}:null;}
 logout(token){if(token)this.db.prepare('DELETE FROM sessions WHERE hash=?').run(hash(token));}
}
