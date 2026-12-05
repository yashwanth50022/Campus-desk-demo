import React,{useEffect,useRef,useState} from 'react';
import {api,recordGrant} from '../lib/api.js';
import {Button} from './Primitives.jsx';

const scopeLabels={
 ATTENDANCE_WRITE:'mark or edit attendance',
 MARKS_WRITE:'enter or edit internal marks',
 SUBJECT_WRITE:'create or edit a subject or class offering',
};

export default function StepUpDialog({request,onClose}){
 const [otp,setOtp]=useState('');const [mobile,setMobile]=useState('');const [sending,setSending]=useState(false);const [verifying,setVerifying]=useState(false);const [error,setError]=useState('');const [notice,setNotice]=useState('');const [cooldown,setCooldown]=useState(0);const inputRef=useRef(null);
 const scope=request?.scope;
 const label=scopeLabels[scope]||'perform this action';

 async function sendCode(){
  setSending(true);setError('');setNotice('');
  try{
   const result=await api.post('/auth/step-up/request',{scope});
   setMobile(result.mobile||'');
   setCooldown(60);
   setNotice('A 6-digit code was sent to your registered mobile number.');
   setTimeout(()=>inputRef.current?.focus(),50);
  }catch(e){
   setError(e.message);
   if(e.code==='OTP_COOLDOWN'&&e.details?.retryAfter)setCooldown(Number(e.details.retryAfter)||60);
  }finally{setSending(false);}
 }
 useEffect(()=>{sendCode();},[]);
 useEffect(()=>{if(!cooldown)return undefined;const timer=setTimeout(()=>setCooldown(c=>Math.max(0,c-1)),1000);return()=>clearTimeout(timer);},[cooldown]);

 async function verify(event){
  event?.preventDefault();
  if(!/^\d{6}$/.test(otp)){setError('Enter the 6-digit code.');return;}
  setVerifying(true);setError('');
  try{
   const result=await api.post('/auth/step-up/verify',{scope,otp});
   recordGrant(scope,result.expiresAt);
   request.resolve();
   onClose?.();
  }catch(e){setError(e.message);}finally{setVerifying(false);}
 }
 function cancel(){request.reject(new Error('Mobile verification was cancelled.'));onClose?.();}

 return <div className="stepup-backdrop" role="presentation" onMouseDown={(e)=>{if(e.target===e.currentTarget)cancel();}}>
  <form className="stepup-card" onSubmit={verify} role="dialog" aria-modal="true" aria-labelledby="stepup-title">
   <div className="stepup-top"><span className="stepup-icon">◷</span><div><div className="eyebrow">SECURITY CHECK</div><h2 id="stepup-title">Verify your mobile</h2></div></div>
   <p className="stepup-copy">To {label}, enter the 6-digit code sent to {mobile||'your registered mobile number'}.</p>
   <label className="stepup-field">Verification code
    <input ref={inputRef} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={otp} onChange={(e)=>setOtp(e.target.value.replace(/\D/g,'').slice(0,6))} placeholder="000000" aria-label="Verification code"/>
   </label>
   {notice&&<p className="stepup-notice" role="status">{notice}</p>}
   {error&&<p className="form-error" role="alert">{error}</p>}
   <div className="stepup-actions">
    <button type="button" className="text-action" onClick={sendCode} disabled={sending||cooldown>0}>{sending?'Sending…':cooldown>0?`Resend in ${cooldown}s`:'Resend code'}</button>
    <div>
     <Button type="button" variant="secondary" onClick={cancel}>Cancel</Button>
     <Button disabled={verifying||otp.length!==6}>{verifying?'Verifying…':'Verify & continue'} <span>→</span></Button>
    </div>
   </div>
   <p className="stepup-fine">The code expires in 5 minutes. A successful check stays valid for 30 minutes for this kind of change only.</p>
  </form>
 </div>;
}
