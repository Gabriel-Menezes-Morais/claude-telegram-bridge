import test from 'node:test';
import assert from 'node:assert/strict';
import { createNotificationTransport } from '../src/notifier-transport.mjs';

const cfg={botToken:'test-token',chatId:123};
const accepted=()=>({ok:true,status:200,json:async()=>({ok:true,result:{message_id:42}})});

test('successful sends consume the complete API body and preserve message payload',async()=>{
  let consumed=false,payload;
  const transport=createNotificationTransport({cfg,fetchImpl:async(url,options)=>{
    assert.equal(url,'https://api.telegram.org/bottest-token/sendMessage');payload=JSON.parse(options.body);
    return{ok:true,status:200,json:async()=>{consumed=true;return{ok:true,result:{message_id:42}}}};
  }});
  const result=await transport.sendMessage('Olá\nresposta completa',[[{text:'Sim',callback_data:'yes'}]]);
  assert.equal(result.messageId,42);assert.equal(consumed,true);assert.equal(payload.text,'Olá\nresposta completa');
  assert.equal(payload.reply_markup.inline_keyboard[0][0].text,'Sim');
});

test('a stalled response body is bounded and is not blindly posted twice',async()=>{
  let calls=0;
  const transport=createNotificationTransport({cfg,totalMs:500,requestMs:50,fetchImpl:async()=>{calls++;return{ok:true,status:200,json:()=>new Promise(()=>{})}}});
  const start=Date.now();
  await assert.rejects(transport.sendMessage('body stall'),error=>error.deliveryUnknown===true&&/confirmado|prazo/i.test(error.message));
  assert.equal(calls,1);assert.ok(Date.now()-start<500);
});

test('definite connection failures retry within the shared invocation deadline',async()=>{
  let clock=0,calls=0;const delays=[];
  const transport=createNotificationTransport({cfg,totalMs:2000,requestMs:200,maxAttempts:3,now:()=>clock,sleep:async ms=>{delays.push(ms);clock+=ms},fetchImpl:async()=>{
    calls++;if(calls<3)throw Object.assign(new Error('fetch failed'),{cause:{code:'ENOTFOUND'}});return accepted();
  }});
  await transport.sendMessage('retry only before request');
  assert.equal(calls,3);assert.equal(delays.length,2);
});

test('a connection reset has unknown delivery and is not retried',async()=>{
  let calls=0;
  const transport=createNotificationTransport({cfg,fetchImpl:async()=>{calls++;throw Object.assign(new Error('reset'),{cause:{code:'ECONNRESET'}})}});
  await assert.rejects(transport.sendMessage('possible accepted POST'),error=>error.deliveryUnknown===true);
  assert.equal(calls,1);
});

test('HTTP/API rejection is propagated without success or duplicate POSTs',async()=>{
  let calls=0;
  const transport=createNotificationTransport({cfg,fetchImpl:async()=>{calls++;return{ok:false,status:403,json:async()=>({ok:false,description:'Forbidden'})}}});
  await assert.rejects(transport.sendMessage('rejected'),error=>error.deliveryUnknown===false&&/403.*Forbidden/.test(error.message));
  assert.equal(calls,1);
});

test('all split messages share one budget rather than resetting it per part',async()=>{
  let clock=0,calls=0;
  const transport=createNotificationTransport({cfg,totalMs:100,requestMs:100,now:()=>clock,fetchImpl:async()=>{calls++;return accepted()}});
  await transport.sendMessage('part 1');clock=101;
  await assert.rejects(transport.sendMessage('part 2'),error=>error.deliveryUnknown===false&&/prazo/i.test(error.message));
  assert.equal(calls,1);
});

test('retry backoff cannot consume the remainder and start another unbounded attempt',async()=>{
  let clock=0,calls=0;
  const transport=createNotificationTransport({cfg,totalMs:100,requestMs:100,now:()=>clock,sleep:async ms=>{clock+=ms},fetchImpl:async()=>{calls++;throw Object.assign(new Error('dns'),{cause:{code:'ENOTFOUND'}})}});
  await assert.rejects(transport.sendMessage('short budget'));
  assert.equal(calls,1);
});

test('malformed acknowledgement is unknown, and errors redact bot credentials',async()=>{
  const transport=createNotificationTransport({cfg,fetchImpl:async()=>({ok:true,status:200,json:async()=>{throw new Error('bad body '+cfg.botToken)}})});
  await assert.rejects(transport.sendMessage('bad body'),error=>error.deliveryUnknown===true&&!error.message.includes(cfg.botToken));
});

test('notifiers honor an explicitly configured local Bot API endpoint',async()=>{
  const transport=createNotificationTransport({cfg:{...cfg,telegramApiBase:'http://127.0.0.1:8081'},fetchImpl:async url=>{assert.equal(url,'http://127.0.0.1:8081/bottest-token/sendMessage');return accepted()}});
  await transport.sendMessage('local endpoint');
});

test('a success acknowledgement without a message identifier is not marked delivered',async()=>{
  let calls=0;
  const transport=createNotificationTransport({cfg,fetchImpl:async()=>{calls++;return{ok:true,status:200,json:async()=>({ok:true})}}});
  await assert.rejects(transport.sendMessage('incomplete acknowledgement'),error=>error.deliveryUnknown===true);
  assert.equal(calls,1);
});
