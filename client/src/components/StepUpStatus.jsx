import React,{useEffect,useState} from 'react';
import {activeGrants} from '../lib/api.js';

const labels={ATTENDANCE_WRITE:'Attendance',MARKS_WRITE:'Marks',SUBJECT_WRITE:'Subjects'};

// Shows staff how long each OTP verification stays valid. After it ends, the next
// protected change asks for a new code.
export default function StepUpStatus(){
 const [,tick]=useState(0);
 useEffect(()=>{
  const refresh=()=>tick(n=>n+1);
  window.addEventListener('campus-desk:grants',refresh);
  const timer=setInterval(refresh,15000);
  return()=>{window.removeEventListener('campus-desk:grants',refresh);clearInterval(timer);};
 },[]);
 const items=activeGrants();
 if(!items.length)return null;
 return <div className="stepup-status" role="status" aria-live="polite">
  {items.map(({scope,expiresAt})=>{
   const minutes=Math.max(1,Math.ceil((expiresAt-Date.now())/60000));
   return <span className="stepup-chip" key={scope}>✓ {labels[scope]||scope} verified for {minutes} more {minutes===1?'minute':'minutes'}</span>;
  })}
 </div>;
}
