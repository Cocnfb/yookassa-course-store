import {Buffer} from 'node:buffer';
export function money(minor){if(!Number.isSafeInteger(minor)||minor<1)throw Error('Invalid amount');return `${Math.floor(minor/100)}.${String(minor%100).padStart(2,'0')}`;}
export function minor(value){const match=/^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));if(!match)throw Error('Invalid provider amount');const result=Number(match[1])*100+Number((match[2]||'').padEnd(2,'0'));if(!Number.isSafeInteger(result))throw Error('Amount overflow');return result;}
export class YooKassa{
 constructor({shopId,secret,expectTest=true,fetchImpl=fetch}){this.shopId=String(shopId);this.secret=secret;this.expectTest=expectTest;this.fetch=fetchImpl;}
 async call(path,method='GET',body,idempotency){
  const response=await this.fetch(`https://api.yookassa.ru/v3/${path}`,{method,headers:{Authorization:`Basic ${Buffer.from(`${this.shopId}:${this.secret}`).toString('base64')}`,'Content-Type':'application/json',...(idempotency?{'Idempotence-Key':idempotency}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error(`Payment provider returned ${response.status}`);
  return response.json();
 }
 async create(order,returnUrl){
  const result=await this.call('payments','POST',{amount:{value:money(order.amount_minor),currency:order.currency},capture:true,confirmation:{type:'redirect',return_url:returnUrl},description:order.product_id==='guide'?'cocnfb: гайд':'cocnfb: курс',metadata:{orderId:order.id,productId:order.product_id}},order.id);
  if(!result.id||!result.confirmation?.confirmation_url||typeof result.test!=='boolean'||result.test!==this.expectTest||result.amount?.currency!==order.currency||minor(result.amount?.value)!==order.amount_minor||result.metadata?.orderId!==order.id||result.metadata?.productId!==order.product_id||String(result.recipient?.account_id)!==this.shopId)throw Error('Unexpected payment response or mode');
  const url=new URL(result.confirmation.confirmation_url);if(url.protocol!=='https:'||url.username||url.password)throw Error('Invalid payment URL');
  return {paymentId:result.id,checkoutUrl:url.href};
 }
 async inspect(order){
  const result=await this.call(`payments/${encodeURIComponent(order.provider_payment_id)}`);
  if(result.id!==order.provider_payment_id||result.metadata?.orderId!==order.id||result.metadata?.productId!==order.product_id||String(result.recipient?.account_id)!==this.shopId||Boolean(result.test)!==this.expectTest||result.amount?.currency!==order.currency||minor(result.amount?.value)!==order.amount_minor)throw Error('Payment identity, merchant, amount, currency or mode mismatch');
  return result.status==='succeeded'&&result.paid===true?'paid':result.status==='canceled'?'canceled':'pending';
 }
 async inspectRefund(refundId){
  if(!/^[a-zA-Z0-9-]{8,80}$/.test(refundId))throw Error('Invalid refund id');
  const result=await this.call(`refunds/${encodeURIComponent(refundId)}`);
  if(result.id!==refundId||result.status!=='succeeded'||!result.payment_id)throw Error('Unconfirmed refund');
  return {id:result.id,paymentId:result.payment_id,amountMinor:minor(result.amount?.value),currency:result.amount?.currency};
 }
}
export class ResendMailer{
 constructor({apiKey,from,fetchImpl=fetch}){this.key=apiKey;this.from=from;this.fetch=fetchImpl;}
 async send(message,key){
  const response=await this.fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${this.key}`,'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({from:this.from,to:[message.to],subject:message.subject,html:message.html,text:message.text}),signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error(`Email provider returned ${response.status}`);
  const result=await response.json();if(!result.id)throw Error('No email receipt');return result.id;
 }
}
