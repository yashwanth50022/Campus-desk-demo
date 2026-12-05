const API='/api/v1';
let refreshing=null;

// Verified step-up windows per scope (scope -> expiry in ms). Display only: the server
// is the real gate and re-checks every write.
const grants=new Map();
function announceGrants(){if(typeof window!=='undefined')window.dispatchEvent(new CustomEvent('campus-desk:grants'));}
export function recordGrant(scope,expiresAt){grants.set(scope,new Date(expiresAt).getTime());announceGrants();}
export function clearGrants(scope){if(scope)grants.delete(scope);else grants.clear();announceGrants();}
export function activeGrants(){const now=Date.now();return [...grants].filter(([,exp])=>exp>now).map(([scope,exp])=>({scope,expiresAt:exp}));}

export class ApiRequestError extends Error {
  constructor(message,{status,code,details}={}){super(message);this.name='ApiRequestError';this.status=status;this.code=code;this.details=details;}
}

async function request(path,options={},retry=true){
 const response=await fetch(`${API}${path}`,{...options,credentials:'include',headers:{...(options.body?{'Content-Type':'application/json'}:{}),...options.headers}});
 if(response.status===401&&retry&&!['/auth/login','/auth/refresh','/auth/logout','/auth/password-reset/request','/auth/password-reset/confirm'].includes(path)){
  if(!refreshing)refreshing=fetch(`${API}/auth/refresh`,{method:'POST',credentials:'include'}).finally(()=>{refreshing=null;});
  const refreshed=await refreshing;
  if(refreshed.ok)return request(path,options,false);
 }
 const contentType=response.headers.get('content-type')||'';
 if(!response.ok){
  const data=contentType.includes('application/json')?await response.json():{error:{message:'The request failed.'}};
  throw new ApiRequestError(data.error?.message||'The request failed.',{status:response.status,code:data.error?.code,details:data.error?.details});
 }
 return contentType.includes('application/json')?response.json():response.text();
}

// App.jsx listens for this event and opens the OTP dialog. The promise settles when
// the user verifies (or cancels), after which the original write is retried once.
function awaitStepUp(scope,reason){
 return new Promise((resolve,reject)=>{
  if(typeof window==='undefined'){reject(new Error('Mobile verification is unavailable.'));return;}
  window.dispatchEvent(new CustomEvent('campus-desk:step-up',{detail:{scope,reason,resolve,reject}}));
 });
}

async function requestWithStepUp(method,path,body,scope){
 const options={method,...(body===undefined?{}:{body:JSON.stringify(body)})};
 try{return await request(path,options);}
 catch(error){
  if(error.code!=='STEP_UP_REQUIRED')throw error;
  clearGrants(scope);
  await awaitStepUp(scope,error.message);
  return request(path,options);
 }
}

export const api={
 get:(path)=>request(path),
 post:(path,body)=>request(path,{method:'POST',body:JSON.stringify(body)}),
 put:(path,body)=>request(path,{method:'PUT',body:JSON.stringify(body)}),
 patch:(path,body)=>request(path,{method:'PATCH',body:JSON.stringify(body)}),
 postStepUp:(path,body,scope)=>requestWithStepUp('POST',path,body,scope),
 putStepUp:(path,body,scope)=>requestWithStepUp('PUT',path,body,scope),
 patchStepUp:(path,body,scope)=>requestWithStepUp('PATCH',path,body,scope),
 download:async(path)=>{const r=await fetch(`${API}${path}`,{credentials:'include'});if(!r.ok)throw new Error('Could not download report.');return r.blob();},
};
