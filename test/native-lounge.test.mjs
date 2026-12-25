import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {nativeLounge} from '../src/native-lounge.mjs';
test('native chat scope and stale ownership',()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec(`CREATE TABLE rooms(id TEXT,members TEXT);
 INSERT INTO rooms VALUES('one','["a"]'),('two','["a","b"]')`);
 const ac=new AbortController();
 const open=(room='one',p='a',b='runtime')=>nativeLounge(db,p,b,room,{cwd:'cwd',home:'home'},ac.signal);
 const a=open(),stale=open();
 a.ownedConversation.onNativeSession('thread1');
 assert.throws(()=>stale.ownedConversation.assertCurrent());
 assert.equal(open().sessionId,'thread1');
 assert.throws(()=>open().ownedConversation.onNativeSession('other'));
 assert.equal(open('two').sessionId,undefined);
 assert.equal(open('one','a','other').sessionId,undefined);
 assert.throws(()=>open('one','b'));
 assert.throws(()=>open('two').ownedConversation.onNativeSession('thread1'));
 ac.abort();assert.throws(()=>a.ownedConversation.assertCurrent());
 }finally{db.close()}
});
