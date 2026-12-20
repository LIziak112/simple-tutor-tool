import assert from 'node:assert/strict'
import {resolve} from 'node:path'
const {score}=await import(resolve(process.argv[2],'packages/ownclass-l2/kernel.mjs'))
const check=(type,answers,right,wrong)=>{
 const q={type,answers,options:[{text:'a'},{text:'b'},{text:'c'}]}
 assert.equal(score(q,right),10000)
 assert.equal(score(q,wrong),0)
 console.log(type,'10000 / 0')
}
check('judge',{kind:'judge',value:true},{kind:'judge',value:true},{kind:'judge',value:false})
check('choice',{kind:'choice',index:0},{kind:'choice',index:0},{kind:'choice',index:1})
check('multi',{kind:'multi',indexes:[0,2]},{kind:'multi',indexes:[2,0]},{kind:'multi',indexes:[0]})
for(const type of ['solve','apply','find-error'])check(type,{kind:'final',answer:'-3'},{kind:'final',finalAnswer:'-3'},{kind:'final',finalAnswer:'2'})
for(const type of ['fill','response','matching','ordering']){
 assert.equal(score({type},undefined),null)
 console.log(type,'pending on missing input')
}
