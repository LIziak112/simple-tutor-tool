export function transport(req,trustProxy){
 const tls=trustProxy===true&&req.headers['x-forwarded-proto']==='https'
 if(req.headers.origin&&req.headers.origin!==`${tls?'https':'http'}://${req.headers.host}`)throw Error('ORIGIN')
 const name=tls?'__Host-ownclass_v22_sid':'ownclass_v22_sid'
 const attrs='; Path=/; HttpOnly; SameSite=Strict'+(tls?'; Secure':'')
 return {tls,name,attrs}
}
