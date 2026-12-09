const {randomBytes,randomInt,createHash,timingSafeEqual}=require('node:crypto');
const {OAuth2Client}=require('google-auth-library');
const nodemailer=require('nodemailer');
const digest=value=>createHash('sha256').update(value).digest('hex');
const token=()=>randomBytes(32).toString('base64url');
const fail=(statusCode,message)=>Object.assign(Error(message),{statusCode});

function createAuthService({env=process.env,fetcher=fetch,mailer,oauth,now=Date.now}={}) {
  const appUrl=new URL(env.EVUFLIX_APP_URL || 'http://127.0.0.1:3000');
  if(appUrl.protocol!=='https:' && !(appUrl.protocol==='http:' && ['localhost','127.0.0.1'].includes(appUrl.hostname))) throw Error('Authentication needs HTTPS outside localhost.');
  const required=['GOOGLE_CLIENT_ID','GOOGLE_CLIENT_SECRET','TURNSTILE_SITE_KEY','TURNSTILE_SECRET_KEY','SMTP_HOST','SMTP_USER','SMTP_PASS','MAIL_FROM'];
  const ready=required.every(key=>!!env[key]);
  const enabled=env.EVUFLIX_REQUIRE_LOGIN==='true' || (ready && env.EVUFLIX_REQUIRE_LOGIN!=='false');
  const redirect=appUrl.origin+'/auth/google/callback';
  const client=oauth || new OAuth2Client(env.GOOGLE_CLIENT_ID,env.GOOGLE_CLIENT_SECRET,redirect);
  const transport=mailer || (ready ? nodemailer.createTransport({host:env.SMTP_HOST,port:Number(env.SMTP_PORT || 587),secure:env.SMTP_PORT==='465',requireTLS:env.SMTP_PORT!=='465',auth:{user:env.SMTP_USER,pass:env.SMTP_PASS},connectionTimeout:10000,socketTimeout:15000,disableFileAccess:true,disableUrlAccess:true}) : null);
  const transactions=new Map(),pending=new Map(),sessions=new Map(),limits=new Map();
  const secure=appUrl.protocol==='https:';
  const cookie=(name,value,seconds,sameSite='Strict')=>`${name}=${value}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${seconds}${secure?'; Secure':''}`;
  const cookies=req=>Object.fromEntries((req.headers.cookie || '').split(';').map(part=>part.trim().split('=')).filter(pair=>pair.length===2));
  function prune(){for(const map of [transactions,pending,sessions,limits]) for(const [key,value] of map) if(value.until<=now()) map.delete(key);}
  function throttle(key,max,windowMs){
    prune();const slot=limits.get(key) || {count:0,until:now()+windowMs};
    if(slot.count>=max) throw fail(429,'Too many attempts. Please wait before trying again.');
    slot.count++;limits.set(key,slot);
  }
  const current=req=>{const s=sessions.get(digest(cookies(req).evu_session || ''));return s?.until>now()?s:null;};
  const awaiting=req=>{const p=pending.get(digest(cookies(req).evu_pending || ''));return p?.until>now()?p:null;};
  const mask=email=>email.replace(/^(.{1,2})[^@]*@/,'$1•••@');
  async function sendCode(p){
    const code=String(randomInt(100000,1000000));
    // Keep only a salted digest in memory. Never log codes or provider tokens.
    p.code=digest(p.salt+code);p.sentAt=now();p.until=now()+600000;
    try {await transport.sendMail({from:env.MAIL_FROM,to:p.user.email,subject:'Your EVUFLIX verification code',text:`Your EVUFLIX code is ${code}. It expires in 10 minutes. If you did not request this sign-in, ignore this email.`,headers:{'X-Auto-Response-Suppress':'All'}});}
    catch {p.code=null;throw fail(503,'The verification email could not be sent. Try again shortly.');}
  }
  async function turnstile(value,ip){
    if(typeof value!=='string' || value.length<1 || value.length>2048) throw fail(400,'Complete the security check first.');
    const response=await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify',{method:'POST',body:new URLSearchParams({secret:env.TURNSTILE_SECRET_KEY,response:value,remoteip:ip || ''}),signal:AbortSignal.timeout(10000)});
    if(!response.ok) throw fail(503,'The security check is unavailable. Try again.');
    const result=await response.json();
    if(!result.success || result.hostname!==appUrl.hostname || result.action!=='login') throw fail(403,'Security verification failed. Please try again.');
  }
  async function handle(req,res,url,readBody){
    if(!url.pathname.startsWith('/api/auth/') && url.pathname!=='/auth/google/callback') return false;
    res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');
    const reply=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data));return true;};
    if(url.pathname==='/api/auth/status' && req.method==='GET') {
      prune();const user=current(req)?.user,p=awaiting(req);
      return reply(200,{configured:ready,required:enabled,siteKey:ready?env.TURNSTILE_SITE_KEY:null,user:user || null,pending:p?{email:mask(p.user.email),resendAfter:Math.max(0,Math.ceil((p.sentAt+60000-now())/1000))}:null});
    }
    if(req.method==='POST' && req.headers.origin!==appUrl.origin) throw fail(403,'Open this form from the configured EVUFLIX address.');
    if(url.pathname==='/api/auth/logout' && req.method==='POST') {
      sessions.delete(digest(cookies(req).evu_session || ''));pending.delete(digest(cookies(req).evu_pending || ''));
      res.setHeader('Set-Cookie',[cookie('evu_session','',0),cookie('evu_pending','',0)]);return reply(200,{ok:true});
    }
    if(!ready) throw fail(503,'Google sign-in, email verification and Cloudflare are awaiting owner configuration.');
    if(url.pathname==='/api/auth/google' && req.method==='POST') {
      throttle('login:'+req.socket.remoteAddress,10,600000);
      const data=await readBody(req);await turnstile(data.turnstileToken,req.socket.remoteAddress);
      if(transactions.size>=2000) throw fail(503,'Sign-in is busy. Try again shortly.');
      const state=token(),browser=token(),nonce=token(),verifier=token();
      transactions.set(state,{browser:digest(browser),nonce,verifier,until:now()+600000});
      res.setHeader('Set-Cookie',cookie('evu_oauth',browser,600,'Lax'));
      return reply(200,{url:client.generateAuthUrl({scope:['openid','email','profile'],state,nonce,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',prompt:'select_account'})});
    }
    if(url.pathname==='/auth/google/callback' && req.method==='GET') {
      const state=url.searchParams.get('state'),tx=transactions.get(state);transactions.delete(state);
      res.setHeader('Set-Cookie',cookie('evu_oauth','',0,'Lax'));
      const redirectTo=value=>{res.writeHead(303,{Location:appUrl.origin+'/?auth='+value});res.end();return true;};
      if(!tx || tx.until<=now() || tx.browser!==digest(cookies(req).evu_oauth || '')) return redirectTo('expired');
      if(url.searchParams.has('error')) return redirectTo('cancelled');
      try {
        const code=url.searchParams.get('code');if(!code) return redirectTo('failed');
        const {tokens}=await client.getToken({code,codeVerifier:tx.verifier,redirect_uri:redirect});
        const ticket=await client.verifyIdToken({idToken:tokens.id_token,audience:env.GOOGLE_CLIENT_ID});
        const payload=ticket.getPayload();
        if(!payload?.sub || payload.nonce!==tx.nonce || payload.email_verified!==true || !payload.email) return redirectTo('failed');
        throttle('email:'+digest(payload.sub),5,3600000);
        if(pending.size>=2000) return redirectTo('busy');
        const id=token(),p={user:{id:payload.sub,email:payload.email,name:String(payload.name || payload.email.split('@')[0]).slice(0,100)},salt:token(),attempts:0,until:now()+600000};
        await sendCode(p);pending.set(digest(id),p);
        res.setHeader('Set-Cookie',[cookie('evu_oauth','',0,'Lax'),cookie('evu_pending',id,600,'Lax')]);
        return redirectTo('verify');
      }catch{return redirectTo('failed');}
    }
    if(url.pathname==='/api/auth/resend' && req.method==='POST') {
      const p=awaiting(req);if(!p) throw fail(401,'Your verification expired. Sign in with Google again.');
      if(now()-p.sentAt<60000) throw fail(429,'Wait one minute before requesting another code.');
      throttle('resend:'+digest(p.user.id),5,3600000);await sendCode(p);
      res.setHeader('Set-Cookie',cookie('evu_pending',cookies(req).evu_pending,600,'Lax'));return reply(200,{ok:true,resendAfter:60});
    }
    if(url.pathname==='/api/auth/verify' && req.method==='POST') {
      const p=awaiting(req),key=digest(cookies(req).evu_pending || '');
      if(!p) throw fail(401,'Your verification expired. Sign in with Google again.');
      const data=await readBody(req);p.attempts++;
      if(p.attempts>5) {pending.delete(key);throw fail(429,'Too many incorrect codes. Sign in with Google again.');}
      const hash=digest(p.salt+String(data.code));
      if(!/^\d{6}$/.test(String(data.code)) || !p.code || !timingSafeEqual(Buffer.from(hash),Buffer.from(p.code))) throw fail(400,'That code is incorrect. Check the latest email.');
      if(sessions.size>=10000) throw fail(503,'Sign-in is busy. Try again later.');
      sessions.delete(digest(cookies(req).evu_session || ''));
      const id=token();sessions.set(digest(id),{user:p.user,until:now()+8*3600000});pending.delete(key);
      res.setHeader('Set-Cookie',[cookie('evu_session',id,8*3600),cookie('evu_pending','',0)]);return reply(200,{user:p.user});
    }
    throw fail(404,'Authentication route not found.');
  }
  return {handle,current,enabled};
}
module.exports={createAuthService};
