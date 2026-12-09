const {createServerClient,parseCookieHeader,serializeCookieHeader}=require('@supabase/ssr');
const fail=(statusCode,message)=>Object.assign(Error(message),{statusCode});
function createSupabaseService({env=process.env,fetcher=fetch,createClient=createServerClient}={}) {
  const origin=new URL(env.EVUFLIX_APP_URL || 'http://127.0.0.1:3000').origin;
  if(!origin.startsWith('https:') && !['localhost','127.0.0.1'].includes(new URL(origin).hostname))throw Error('Public authentication requires HTTPS.');
  let settingsCache;
  const rates=new Map();
  function rate(req,kind,max=10){
    const now=Date.now();for(const [key,slot]of rates)if(slot.until<now)rates.delete(key);
    const key=kind+':'+req.socket.remoteAddress,slot=rates.get(key)||{count:0,until:now+600000};
    if(slot.count++>=max)throw fail(429,'Too many attempts. Wait a few minutes before trying again.');rates.set(key,slot);
  }
  async function settings(){
    if(settingsCache?.until>Date.now())return settingsCache.data;
    const response=await fetcher(env.SUPABASE_URL+'/auth/v1/settings',{headers:{apikey:env.SUPABASE_PUBLISHABLE_KEY},signal:AbortSignal.timeout(12000)});
    if(!response.ok)throw fail(503,'The account service is starting or unavailable. Please retry shortly.');
    const data=await response.json();settingsCache={until:Date.now()+60000,data};return data;
  }
  function client(req,res){
    if(req.evuSupabase)return req.evuSupabase;
    let jar=parseCookieHeader(req.headers.cookie || '');
    req.evuSupabase=createClient(env.SUPABASE_URL,env.SUPABASE_PUBLISHABLE_KEY,{
      cookieOptions:{httpOnly:true,secure:origin.startsWith('https:'),sameSite:'lax',path:'/'},
      cookies:{getAll:()=>jar,setAll:(cookies,headers)=>{
        jar=jar.filter(old=>!cookies.some(next=>next.name===old.name)).concat(cookies.map(({name,value})=>({name,value})));
        const previous=res.getHeader('Set-Cookie')||[];
        res.setHeader('Set-Cookie',[...(Array.isArray(previous)?previous:[previous]),...cookies.map(({name,value,options})=>serializeCookieHeader(name,value,{...options,httpOnly:true,secure:origin.startsWith('https:')}))]);
        res.setHeader('Cache-Control','private, no-store');
        for(const [name,value]of Object.entries(headers || {}))res.setHeader(name,value);
      }},global:{fetch:(url,options)=>fetcher(url,{...options,signal:options?.signal || AbortSignal.timeout(20000)})}
    });return req.evuSupabase;
  }
  async function authorize(req,res){
    if(req.evuAuthorized)return req.evuUser;
    req.evuAuthorized=true;
    const {data,error}=await client(req,res).auth.getUser();
    req.evuUser=!error && data.user ? {user:{id:data.user.id,email:data.user.email,name:String(data.user.user_metadata?.full_name || data.user.email?.split('@')[0] || 'Member').slice(0,100)}} : null;
    return req.evuUser;
  }
  const cookie=(res,name,value,seconds)=>{
    const previous=res.getHeader('Set-Cookie')||[];
    res.setHeader('Set-Cookie',[...(Array.isArray(previous)?previous:[previous]),serializeCookieHeader(name,value,{httpOnly:true,secure:origin.startsWith('https:'),sameSite:'lax',path:'/',maxAge:seconds})]);
  };
  const pending=req=>parseCookieHeader(req.headers.cookie||'').find(c=>c.name==='evu_email')?.value;
  const mask=email=>email?.replace(/^(.{1,2})[^@]*@/,'$1•••@');
  const profileColumns='id,name,avatar,is_primary,watchlist,progress,history,preferences,likes,updated_at';
  const profileId=req=>parseCookieHeader(req.headers.cookie||'').find(c=>c.name==='evu_profile')?.value;
  const validProfileId=id=>typeof id==='string' && /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id);
  const profileInfo=p=>({id:p.id,name:p.name,avatar:p.avatar,is_primary:p.is_primary});
  function profileInput(data){
    if(typeof data.name!=='string'||!data.name.trim()||data.name.trim().length>30||/[\x00-\x1f]/.test(data.name))throw fail(400,'Enter a profile name between 1 and 30 characters.');
    if(!['blue','red','gold','green','violet','slate'].includes(data.avatar))throw fail(400,'Choose an available avatar.');
    return {name:data.name.trim(),avatar:data.avatar};
  }
  async function requireProfile(req,res,withState=false){
    if(req.evuProfile)return req.evuProfile;
    const session=await authorize(req,res),id=profileId(req);
    if(!session)throw fail(401,'Sign in to choose a profile.');
    if(!validProfileId(id))throw fail(409,'Choose a profile to continue.');
    const {data,error}=await client(req,res).from('evuflix_profiles').select(withState?profileColumns:'id,name,avatar,is_primary').eq('id',id).eq('user_id',session.user.id).maybeSingle();
    if(error)throw fail(503,'Your profile could not be loaded. Please retry.');
    if(!data)throw fail(409,'Choose a profile to continue.');req.evuProfile=data;return data;
  }
  async function captcha(req,value){
    if(!env.TURNSTILE_SITE_KEY || !env.TURNSTILE_SECRET_KEY)return;
    if(typeof value!=='string'||!value||value.length>2048)throw fail(400,'Complete the Cloudflare security check.');
    const r=await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify',{method:'POST',body:new URLSearchParams({secret:env.TURNSTILE_SECRET_KEY,response:value,remoteip:req.socket.remoteAddress}),signal:AbortSignal.timeout(10000)});
    const data=await r.json();if(!data.success || data.hostname!==new URL(origin).hostname || data.action!=='login')throw fail(403,'Cloudflare verification failed. Please retry.');
  }
  async function handle(req,res,url,readBody){
    const authRoute=url.pathname.startsWith('/api/auth/'),dataRoute=url.pathname==='/api/account/state',catalogueRoute=url.pathname==='/api/catalogue',profilesRoute=url.pathname==='/api/profiles'||url.pathname.startsWith('/api/profiles/');
    if(!authRoute && !dataRoute && !catalogueRoute && !profilesRoute && url.pathname!=='/auth/google/callback')return false;
    res.setHeader('Cache-Control','private, no-store');res.setHeader('Referrer-Policy','no-referrer');
    const reply=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data));return true;};
    if(req.method==='POST' && req.headers.origin!==origin)throw fail(403,'Use the configured EVUFLIX address to sign in.');
    const sb=client(req,res);
    if(profilesRoute){
      const session=await authorize(req,res);if(!session)throw fail(401,'Sign in to manage profiles.');const userId=session.user.id;
      if(url.pathname==='/api/profiles' && req.method==='GET'){
        const {data,error}=await sb.from('evuflix_profiles').select('id,name,avatar,is_primary').eq('user_id',userId).order('slot');
        if(error)throw fail(503,'Profiles could not be loaded. Please retry.');
        return reply(200,{profiles:data,activeProfileId:data.some(p=>p.id===profileId(req))?profileId(req):null});
      }
      if(url.pathname==='/api/profiles' && req.method==='POST'){
        const input=profileInput(await readBody(req));
        const {data,error}=await sb.rpc('evuflix_create_profile',{profile_name:input.name,avatar_key:input.avatar});
        if(error)throw fail(error.code==='22023'?400:503,error.code==='22023'?'You can create up to five profiles.':'The profile could not be created. Please retry.');
        return reply(201,{profile:profileInfo(data[0])});
      }
      if(req.method==='POST'){
        const input=await readBody(req);if(!validProfileId(input.id))throw fail(400,'Choose a valid profile.');
        const {data:p,error}=await sb.from('evuflix_profiles').select('id,name,avatar,is_primary').eq('id',input.id).eq('user_id',userId).maybeSingle();
        if(error||!p)throw fail(404,'This profile is not available.');
        if(url.pathname==='/api/profiles/select'){cookie(res,'evu_profile',p.id,365*86400);return reply(200,{profile:p});}
        if(url.pathname==='/api/profiles/update'){
          const values=profileInput(input);const {error}=await sb.from('evuflix_profiles').update({...values,updated_at:new Date().toISOString()}).eq('id',p.id).eq('user_id',userId);
          if(error)throw fail(503,'Profile changes could not be saved.');return reply(200,{profile:{...p,...values}});
        }
        if(url.pathname==='/api/profiles/delete'){
          if(p.is_primary)throw fail(400,'The main profile cannot be deleted. You can edit its name and avatar.');
          const {error}=await sb.from('evuflix_profiles').delete().eq('id',p.id).eq('user_id',userId);
          if(error)throw fail(503,'The profile could not be deleted.');if(profileId(req)===p.id)cookie(res,'evu_profile','',0);return reply(200,{ok:true});
        }
      }
      throw fail(404,'Profile action not found.');
    }
    if(catalogueRoute && req.method==='GET') {
      const skip=Math.max(0,Math.min(10000,Number(url.searchParams.get('skip'))||0));
      let query=sb.from('evuflix_catalogue').select('metadata').order('id').range(skip,skip+99);
      const kind=url.searchParams.get('type');if(['movie','series'].includes(kind))query=query.eq('kind',kind);
      const {data,error}=await query;if(error)throw fail(503,'Saved catalogue is unavailable.');
      return reply(200,{metas:data.map(row=>row.metadata)});
    }
    if(url.pathname==='/api/auth/status' && req.method==='GET') {
      const [config,session]=await Promise.all([settings(),authorize(req,res)]),email=pending(req);
      return reply(200,{configured:true,provider:'supabase',required:true,googleEnabled:!!config.external?.google,emailEnabled:!!config.external?.email,siteKey:env.TURNSTILE_SITE_KEY || null,cloudflare:!!env.TURNSTILE_SITE_KEY && !!env.TURNSTILE_SECRET_KEY,user:session?.user || null,pending:email?{email:mask(email),resendAfter:0}:null});
    }
    if(url.pathname==='/api/auth/google' && req.method==='POST') {
      rate(req,'google');const config=await settings();if(!config.external?.google)throw fail(503,'Google is not enabled in this Supabase project yet. Use an email code or ask the owner to connect Google.');
      const data=await readBody(req);await captcha(req,data.turnstileToken);
      const result=await sb.auth.signInWithOAuth({provider:'google',options:{redirectTo:origin+'/auth/google/callback',skipBrowserRedirect:true}});
      if(result.error)throw fail(502,'Google sign-in could not start. Please retry.');return reply(200,{url:result.data.url});
    }
    if(url.pathname==='/auth/google/callback' && req.method==='GET') {
      const code=url.searchParams.get('code');const result=code?await sb.auth.exchangeCodeForSession(code):{error:true};
      if(!result.error)cookie(res,'evu_profile','',0);
      res.writeHead(303,{Location:origin+'/?auth='+(result.error?'failed':'success')});res.end();return true;
    }
    if((url.pathname==='/api/auth/email'||url.pathname==='/api/auth/resend') && req.method==='POST') {
      rate(req,'email',5);const data=await readBody(req),email=(data.email || pending(req) || '').trim().toLowerCase();
      if(email.length>254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw fail(400,'Enter a valid email address.');
      // A token must be verified exactly once. Until the Supabase dashboard
      // protection is enabled, enforce it here; afterwards forward to GoTrue.
      const upstreamCaptcha=env.SUPABASE_CAPTCHA_ENABLED==='true';
      if(!upstreamCaptcha)await captcha(req,data.turnstileToken);
      else if(!data.turnstileToken)throw fail(400,'Complete the Cloudflare security check.');
      const {error}=await sb.auth.signInWithOtp({email,options:{shouldCreateUser:true,captchaToken:upstreamCaptcha?data.turnstileToken:undefined,emailRedirectTo:origin+'/auth/google/callback'}});
      if(error)throw fail(error.status===429?429:503,'Email could not be sent. Check the address, security check and project email delivery settings.');
      cookie(res,'evu_email',email,600);return reply(200,{ok:true,email:mask(email),resendAfter:60});
    }
    if(url.pathname==='/api/auth/verify' && req.method==='POST') {
      rate(req,'verify',15);const data=await readBody(req),email=pending(req);
      if(!email)throw fail(401,'Request a new email code.');
      if(!/^\d{6,10}$/.test(String(data.code)))throw fail(400,'Enter the code from your latest email.');
      const {data:verified,error}=await sb.auth.verifyOtp({email,token:String(data.code),type:'email'});
      if(error || !verified.user)throw fail(400,'The code is incorrect or expired. Use the latest email or request a new code.');
      cookie(res,'evu_email','',0);cookie(res,'evu_profile','',0);return reply(200,{user:{id:verified.user.id,email:verified.user.email,name:verified.user.user_metadata?.full_name || email.split('@')[0]}});
    }
    if(url.pathname==='/api/auth/logout' && req.method==='POST') {
      const {error}=await sb.auth.signOut({scope:'local'});if(error)throw fail(503,'Sign-out failed. Retry.');cookie(res,'evu_email','',0);cookie(res,'evu_profile','',0);return reply(200,{ok:true});
    }
    if(dataRoute) {
      const session=await authorize(req,res);if(!session)throw fail(401,'Sign in to sync your account.');
      const userId=session.user.id;
      const profile=await requireProfile(req,res,true);
      if(req.method==='GET') {
        return reply(200,{state:profile});
      }
      if(req.method==='POST') {
        const input=await readBody(req),patch={updated_at:new Date().toISOString()};
        if(input.profile_id!==profile.id)throw fail(409,'Your active profile changed. Reload before saving.');
        for(const key of ['watchlist','progress','history','preferences','likes'])if(Object.hasOwn(input,key))patch[key]=input[key];
        if(patch.watchlist && (!Array.isArray(patch.watchlist)||patch.watchlist.length>2000||patch.watchlist.some(id=>typeof id!=='string'||id.length>100)))throw fail(400,'Invalid watchlist.');
        for(const key of ['progress','history','preferences','likes'])if(Object.hasOwn(patch,key) && (!patch[key]||typeof patch[key]!=='object'||Array.isArray(patch[key])))throw fail(400,'Invalid profile settings.');
        const saved=await sb.from('evuflix_profiles').update(patch).eq('id',profile.id).eq('user_id',userId);
        if(saved.error)throw fail(503,'Cloud save failed. Your local copy is retained.');return reply(200,{ok:true});
      }
    }
    throw fail(404,'Account route not found.');
  }
  return {handle,authorize,requireProfile,current:req=>req.evuUser,currentProfile:req=>req.evuProfile,enabled:true,canonicalOrigin:origin};
}
module.exports={createSupabaseService};
