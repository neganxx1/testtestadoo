/* NOVA browser streaming service. Runs on the owner's computer; no external app. */
const http = require('node:http');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
if(process.env.NODE_ENV!=='test' && fs.existsSync(path.join(__dirname,'.env'))) process.loadEnvFile(path.join(__dirname,'.env'));
const { randomUUID, randomBytes, timingSafeEqual } = require('node:crypto');
const { spawn } = require('node:child_process');
const torrentStream = require('torrent-stream');
const ffmpeg = require('ffmpeg-static');
const streamPolicy=require('./assets/js/stream-policy.js');
const swarm = require('./tools/swarm.cjs');
const subtitles = require('./subtitle-service.cjs').createSubtitleService();
const artwork = require('./artwork-service.cjs').createArtworkService();
const auth = process.env.SUPABASE_URL && process.env.SUPABASE_PUBLISHABLE_KEY ? require('./supabase-service.cjs').createSupabaseService() : require('./auth-service.cjs').createAuthService();
const ROOT = __dirname;
const CACHE = path.join(ROOT, '.nova-cache');
const PORT = Number(process.env.PORT || process.argv[2] || 3000);
const HOST = process.env.NOVA_HOST || '127.0.0.1';
/* Several catalogue edges are queried in parallel and merged: whichever cache
   answers first wins, and one slow edge never empties the source list. */
const PROVIDER_MANIFEST = process.env.NOVA_PROVIDER_MANIFEST;
const PROVIDERS = (process.env.NOVA_PROVIDERS || '').split(',').map(value => value.trim()).filter(Boolean)
  .map(value => value.replace(/\/manifest\.json$/, ''));
const PROVIDER_POOL = PROVIDERS.length ? PROVIDERS
  : PROVIDER_MANIFEST ? [PROVIDER_MANIFEST.replace(/\/manifest\.json$/, '')]
  : [
      'https://torrentio.strem.fun/sort=seeders',
      'https://torrentio.strem.fun',
      'https://torrentio.strem.fun/providers=yts,eztv,rarbg,1337x,thepiratebay,kickass,torlock'
    ];
/* .torrent metadata mirrors: a magnet handshake spends 20s on DHT and can fail
   on a cold swarm, while the cached info dictionary lands in ~200ms. */
const METADATA_MIRRORS = (process.env.NOVA_METADATA_MIRRORS || 'https://itorrents.net/torrent,https://itorrents.org/torrent')
  .split(',').map(value => value.trim().replace(/\/+$/, '')).filter(Boolean);
const torrentCache = new Map();
const sources = new Map();
const requests = new Map();
const sessions = new Map();
const DEFAULT_TRACKERS = require('./tools/trackers.json');
const MIME = { '.html':'text/html; charset=utf-8', '.js':'application/javascript', '.css':'text/css', '.json':'application/json', '.svg':'image/svg+xml', '.jpg':'image/jpeg', '.png':'image/png', '.webp':'image/webp', '.mp4':'video/mp4', '.webm':'video/webm', '.m3u8':'application/vnd.apple.mpegurl', '.ts':'video/mp2t', '.vtt':'text/vtt; charset=utf-8' };
const { failure, json, readJson, validId } = require('./http-utils.cjs');
const body = request => readJson(request, request.url === '/api/account/state' ? 131072 : 8192);
function internalPlayback(req,url,session) {
  if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) || !url.pathname.endsWith('/original'))return false;
  const key=url.searchParams.get('engine');
  return typeof key==='string' && /^[a-f\d]{64}$/.test(key) && key.length===session.internalToken?.length && timingSafeEqual(Buffer.from(key),Buffer.from(session.internalToken));
}

async function providerStreams(base, type, id) {
  const response = await fetch(`${base}/stream/${type}/${encodeURIComponent(id)}.json`, {signal:AbortSignal.timeout(9000)});
  if (!response.ok) throw failure(502,`The source provider returned ${response.status}.`);
  const data = await response.json();
  return Array.isArray(data.streams) ? data.streams : [];
}

const seedersOf = stream => Number((`${stream.title || ''}`.match(/(?:👤|seeders?[:\s]*)\s*(\d+)/u) || [])[1] || 0);

async function providerSources(type, id) {
  if (!validId(type,id)) throw failure(400,'Invalid movie or episode identifier');
  const key = `${type}/${id}`;
  const prior = requests.get(key);
  if (prior && prior.until > Date.now()) return prior.promise;
  const promise = (async () => {
    const results = await Promise.allSettled(PROVIDER_POOL.map(base => providerStreams(base, type, id)));
    const merged = [];
    const seen = new Set();
    let answered = 0;
    let reason = '';
    for (const result of results) {
      if (result.status === 'rejected') { reason = result.reason?.message || reason; continue; }
      answered += 1;
      for (const stream of result.value) {
        if (!stream || (!stream.infoHash && !stream.url)) continue;
        // The same torrent is listed by several indexers; keep one copy.
        const identity = `${stream.infoHash || stream.url}|${stream.fileIdx ?? ''}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        merged.push(stream);
      }
    }
    if (!answered) throw failure(502, reason || 'The source provider did not answer. Try again in a moment.');
    const batch = randomUUID();
    return merged
      .map((stream, index) => ({stream, index, seeders: seedersOf(stream)}))
      .sort((a, b) => b.seeders - a.seeders || a.index - b.index)
      .slice(0, 300)
      .map(({stream}, index) => {
        const sourceKey = `${batch}:${index}`;
        sources.set(sourceKey, {stream, until:Date.now()+30*60e3});
        return {...stream, sourceKey};
      });
  })().catch(error => { requests.delete(key); throw error; });
  requests.set(key,{promise,until:Date.now()+10*60e3});
  return promise;
}

async function torrentFile(hash) {
  const cached = torrentCache.get(hash);
  if (cached && cached.until > Date.now()) return cached.buffer;
  for (const mirror of METADATA_MIRRORS) {
    try {
      const response = await fetch(`${mirror}/${hash.toUpperCase()}.torrent`, {signal:AbortSignal.timeout(7000)});
      if (!response.ok) continue;
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length || buffer.length > 8*1024*1024) continue;
      torrentCache.set(hash,{buffer,until:Date.now()+6*3600e3});
      if (torrentCache.size > 60) torrentCache.delete(torrentCache.keys().next().value);
      return buffer;
    } catch {}
  }
  torrentCache.set(hash,{buffer:null,until:Date.now()+60e3});
  if (torrentCache.size > 60) torrentCache.delete(torrentCache.keys().next().value);
  return null;
}

/* Announce to trackers ourselves and hand every peer to the engine. The bundled
   tracker client never speaks the modern protocol, and DHT alone is too slow on
   a cold swarm. First peers usually land in under a second. */
function feedPeers(session, hash, trackers) {
  const attach = list => {
    for (const address of list) {
      if (session.stopped || !session.engine) return;
      try { session.engine.connect(address); } catch {}
    }
  };
  const round = async fresh => {
    if (session.stopped || !session.engine) return;
    try {
      let streamed = false;
      const peers = await swarm.discover(hash, trackers, {
        cache: (session.peerRounds || 0) === 0 && !fresh,
        onPeers: arrived => {
          streamed = true;
          session.peerAnnounced = (session.peerAnnounced || 0) + arrived.length;
          attach(arrived);
        }
      });
      session.peerRounds = (session.peerRounds || 0) + 1;
      if (!streamed) {
        session.peerAnnounced = Math.max(session.peerAnnounced || 0, peers.length);
        attach(peers);
      }
    } catch {}
  };
  round(false);
  session.peerTimer = setInterval(() => round(false), 45000);
  session.peerTimer.unref?.();
  return round;
}

function parseRange(header, length) {
  if (!header) return {start:0,end:length-1};
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) throw failure(416,'Invalid byte range');
  const start = match[1] ? Number(match[1]) : Math.max(0,length-Number(match[2]));
  const end = match[1] ? (match[2] ? Math.min(Number(match[2]),length-1) : length-1) : length-1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= length) throw failure(416,'Range outside file');
  return {start,end};
}

function sendFile(req,res,filename,sourceFile) {
  const size = sourceFile ? sourceFile.length : fs.statSync(filename).size;
  let range;
  try { range = parseRange(req.headers.range,size); } catch (error) { res.writeHead(416,{'Content-Range':`bytes */${size}`}); res.end(); return; }
  const headers = {'Content-Type':MIME[path.extname(filename)] || 'application/octet-stream','Accept-Ranges':'bytes','Content-Length':range.end-range.start+1,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
  if (req.headers.range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
  res.writeHead(req.headers.range ? 206 : 200, headers);
  if (req.method === 'HEAD') {res.end(); return;}
  const stream = sourceFile ? sourceFile.createReadStream(range) : fs.createReadStream(filename,range);
  if (process.env.NOVA_DEBUG && sourceFile) {
    const started=Date.now();let written=0;
    stream.on('data',chunk=>{written+=chunk.length;});
    res.on('close',()=>console.error(`[original] ${req.method} range=${req.headers.range||'-'} -> ${range.start}-${range.end} sent=${(written/1048576).toFixed(2)}MB in ${Date.now()-started}ms`));
  }
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function failSession(session,message){
  if(session.stopped)return;
  session.status='error';session.error=message;clearTimeout(session.startupTimer);clearInterval(session.peerTimer);
  session.cancelWait?.();session.cancelWait=null;
  session.process?.kill();session.probeProcess?.kill();session.engine?.destroy(()=>{});
}
function stopSession(session) {
  sessions.delete(session.id);
  session.stopped = true;
  clearTimeout(session.startupTimer);clearInterval(session.peerTimer);session.cancelWait?.();session.cancelWait=null;
  session.process?.kill();
  session.probeProcess?.kill();
  session.engine?.destroy(() => {});
  // Each session is a direct UUID child of this application's cache directory.
  if (path.dirname(session.folder) === CACHE && /^[a-f\d-]{36}$/.test(path.basename(session.folder))) {
    setTimeout(() => fsp.rm(session.folder,{recursive:true,force:true}).catch(() => {}),1000).unref();
  }
}

function awaitWires(session, engine, timeout) {
  const live = () => engine.swarm?.wires?.length || 0;
  if (live()) return Promise.resolve();
  // A release whose tracker peers never complete a handshake has no data to
  // read. Failing here in seconds is what lets the client pick another source
  // instead of staring at a buffer for a minute.
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); clearInterval(tick); session.cancelWait = null; };
    const timer = setTimeout(() => { cleanup(); reject(Error('No reachable peers were found for this release.')); }, timeout);
    const tick = setInterval(() => {
      if (session.stopped) { cleanup(); reject(Error('Playback cancelled.')); return; }
      if (live()) { cleanup(); resolve(); }
    }, 200);
    session.cancelWait = () => { cleanup(); reject(Error('Playback cancelled.')); };
  });
}

async function probeSource(session,input,stream){
  const log=await new Promise((resolve,reject)=>{
    const probeStarted=Date.now();const probe=spawn(ffmpeg,['-hide_banner','-nostdin','-nofind_stream_info',...(stream.infoHash?['-seekable','0']:[]),'-analyzeduration','1000000','-probesize','524288','-i',input],{windowsHide:true,stdio:['ignore','ignore','pipe']});session.probeProcess=probe;let text='';
    const timer=setTimeout(()=>{probe.kill();if(process.env.NOVA_DEBUG)console.error('[probe] timeout\n'+text.slice(-4000));reject(Error(session.automatic?'This release is too slow to start. Pick another source.':'This source did not respond quickly enough.'));},session.automatic?12000:45000);
    probe.stderr.on('data',chunk=>{text=(text+chunk.toString()).slice(-32000);});
    probe.on('error',()=>{clearTimeout(timer);reject(Error('Audio verification could not start.'));});
    probe.on('close',()=>{clearTimeout(timer);session.probeProcess=null;if(process.env.NOVA_DEBUG)console.error('[probe] closed in '+(Date.now()-probeStarted)+'ms\n'+text.slice(-1200));if(session.stopped)return reject(Error('Playback cancelled.'));resolve(text);});
  });
  const videoLine=(log.match(/Stream #\d+:\d+[^\r\n]*: Video:[^\r\n]*/)||[''])[0];
  const codec=((/Video:\s*([a-z0-9_]+)/i.exec(videoLine)||[])[1]||'').toLowerCase();
  const size=/(\d{2,5})x(\d{2,5})/.exec(videoLine);
  let audio;
  try {
    audio=streamPolicy.audioChoice(log,{allowUnlabelled:streamPolicy.language(stream)!=='other',allowSilent:process.env.NODE_ENV==='test'});
  } catch {
    // A release without an English track still plays: keep picture, take the
    // default track. Failing here is how a healthy file becomes a dead screen.
    audio=streamPolicy.audioChoice(log,{allowAny:true,allowSilent:true});
  }
  return {audio,codec,width:size?Number(size[1]):0,height:size?Number(size[2]):0};
}
async function prepareSession(session,stream,quality) {
  await fsp.mkdir(session.folder,{recursive:true});
  if (session.stopped) return;
  let input;
  let media=null;
  if (stream.infoHash) {
    if (!/^[a-f\d]{40}$/i.test(stream.infoHash)) throw Error('Invalid torrent identifier');
    const hash=stream.infoHash.toLowerCase();
    const trackers = [...new Set([...(stream.sources || []).filter(s => /^tracker:(https?|udp):\/\//.test(s)).map(s => s.slice(8)), ...DEFAULT_TRACKERS])];
    const engineOptions={path:path.join(session.folder,'torrent'),tmp:path.join(session.folder,'metadata'),connections:140,uploads:2,trackers,verify:false};
    const metadata=await torrentFile(hash);
    const engine = metadata
      ? torrentStream(metadata,engineOptions)
      : torrentStream(`magnet:?xt=urn:btih:${hash}${trackers.map(t => '&tr='+encodeURIComponent(t)).join('')}`,engineOptions);
    session.engine = engine;
    engine.listen();
    if (metadata && String(engine.infoHash||'').toLowerCase() !== hash) {
      engine.destroy(() => {});
      session.engine=null;
      throw Error('The cached metadata did not match this release.');
    }
    session.feedPeers = feedPeers(session,hash,trackers);
    await new Promise((resolve,reject) => {
      const timer = setTimeout(() => {engine.destroy(() => {});reject(Error('No torrent metadata received.'));},session.automatic?20000:75000);
      const cleanup=()=>{clearTimeout(timer);session.cancelWait=null;};
      session.cancelWait=()=>{cleanup();reject(Error('Playback cancelled.'));};
      engine.once('ready',() => {cleanup();resolve();});
      engine.once('error',error => {cleanup();reject(error);});
      engine.on('error',() => {});
    });
    if (session.stopped) {engine.destroy(() => {});return;}
    // The handshake can consume the first announce; ask again now that the
    // swarm accepts wires, so one slow peer is never the only peer.
    session.feedPeers(true);
    engine.files.forEach(file => file.deselect());
    const file = Number.isInteger(stream.fileIdx) && engine.files[stream.fileIdx] ? engine.files[stream.fileIdx] : engine.files.filter(f => /\.(mp4|mkv|webm|avi|m4v|mov|ts)$/i.test(f.name)).sort((a,b) => b.length-a.length)[0];
    if (!file) throw Error('No video file was found in this source.');
    file.select();
    session.file = file;
    const stem = path.basename(file.name,path.extname(file.name)).toLowerCase();
    session.subtitles = engine.files.filter(f => /\.(srt|vtt)$/i.test(f.name) && f.length < 2*1024*1024 && path.basename(f.name).toLowerCase().startsWith(stem)).slice(0,12);
    session.status='buffering';session.phase='finding-peers';
    await awaitWires(session,engine,session.automatic?6000:20000);
    input = `http://127.0.0.1:${PORT}/api/session/${session.id}/original?engine=${session.internalToken}`;
  } else {
    const url = new URL(stream.url);
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw Error('This source is not supported by the browser service.');
    input = url.href;
  }
  session.status = 'buffering';session.phase='checking-audio';
  const maxWidth = {'480':854,'720':1280,'1080':1920,'2160':3840}[quality] || 1280;
  if (session.automatic) media = await probeSource(session,input,stream);
  if(session.stopped)return;
  session.phase='encoding';
  // H.264 already plays in every browser: remux it instead of re-encoding.
  // That cuts start-up from a full transcode to a segment copy.
  const copy = !!media && /^(h264|avc)/.test(media.codec) && media.width > 0 && media.width <= 1920;
  const args = ['-hide_banner','-loglevel','warning','-nostdin','-y',...(stream.infoHash?['-seekable','0']:[]),'-probesize','1M','-analyzeduration','2000000','-i',input,
    '-map','0:v:0',...(media?.audio?['-map',media.audio]:media?['-an']:['-map','0:a:0?']),'-sn',
    ...(copy
      ? ['-c:v','copy']
      : ['-c:v','libx264','-preset','veryfast','-crf','23','-vf',`scale=w='min(${maxWidth},iw)':h=-2`,'-force_key_frames','expr:gte(t,n_forced*2)']),
    '-c:a','aac','-b:a','128k','-ac','2','-f','hls','-hls_time',copy?'4':'2','-hls_list_size','0','-hls_playlist_type','event',
    '-hls_segment_filename',path.join(session.folder,'segment%06d.ts'),path.join(session.folder,'index.m3u8')];
  const process = spawn(ffmpeg,args,{windowsHide:true,stdio:['ignore','ignore','pipe']});
  session.process = process;
  session.log = '';
  process.stderr.on('data',data => {session.log=(session.log+data.toString()).slice(-4000);});
  process.on('error',() => {session.status='error';session.error='Video conversion could not start.';});
  const traceEncode=globalThis.process.env.NOVA_DEBUG;
  process.on('exit',code => {
    if(traceEncode&&code!==0)console.error('[encode] exit '+code+'\n'+session.log.slice(-1500));
    if (session.stopped||session.status==='error') return;
    session.status = code === 0 ? 'complete' : 'error';
    if (code !== 0) session.error ||= 'This source could not be decoded. Choose another release.';
  });
}

function toVtt(text) {
  text = text.replace(/^\uFEFF/,'').replace(/\r/g,'');
  return text.startsWith('WEBVTT') ? text : 'WEBVTT\n\n'+text.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g,'$1.$2');
}

async function route(req,res) {
  const url = new URL(req.url,`http://127.0.0.1:${PORT}`);
  if(auth.canonicalOrigin && req.method==='GET' && ['/', '/index.html'].includes(url.pathname) && req.headers.host!==new URL(auth.canonicalOrigin).host){
    res.writeHead(307,{Location:auth.canonicalOrigin+url.pathname+url.search,'Cache-Control':'no-store'});return res.end();
  }
  if(await auth.handle(req,res,url,body)) return;
  if(auth.authorize && /^\/api\/(sources|play|session)(?:\/|$)/.test(url.pathname))await auth.authorize(req,res);
  if(auth.requireProfile && auth.current(req) && /^\/api\/(sources|play|session)(?:\/|$)/.test(url.pathname) && req.method!=='DELETE')await auth.requireProfile(req,res);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) throw failure(403,'Cross-origin request blocked');
  }
  if (url.pathname === '/api/health') return json(res,200,{service:'EVUFLIX',engine:!!ffmpeg && fs.existsSync(ffmpeg),mode:'browser',capacity:2});
  if (url.pathname === '/api/artwork' && req.method === 'GET') return json(res,200,await artwork.lookup(url.searchParams.get('type'),url.searchParams.get('id')));
  if (url.pathname === '/api/subtitles' && req.method === 'GET') {
    const type=url.searchParams.get('type'),id=url.searchParams.get('id');
    if(!validId(type,id)) throw failure(400,'Invalid subtitle title or episode');
    return json(res,200,{subtitles:await subtitles.list(type,id)});
  }
  const caption=/^\/api\/subtitle\/([a-f\d-]{36})$/.exec(url.pathname);
  if(caption && req.method === 'GET') {
    const text=await subtitles.download(caption[1]);
    res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'private, max-age=600','X-Content-Type-Options':'nosniff'});
    return res.end(text);
  }
  if (url.pathname === '/api/sources' && req.method === 'GET') {
    if(auth.enabled && !auth.current(req)) throw failure(401,'Sign in to watch this title.');
    if(url.searchParams.get('refresh')==='1') requests.delete(`${url.searchParams.get('type')}/${url.searchParams.get('id')}`);
    return json(res,200,{streams:await providerSources(url.searchParams.get('type'),url.searchParams.get('id'))});
  }
  if (url.pathname === '/api/play' && req.method === 'POST') {
    if(auth.enabled && !auth.current(req)) throw failure(401,'Sign in to watch this title.');
    const data = await body(req);
    const source = sources.get(data.sourceKey);
    if (!source || source.until < Date.now()) throw failure(410,'Source expired. Refresh sources.');
    if (!source.stream.infoHash && !source.stream.url) throw failure(422,'This provider requires an external player. Choose another source.');
    if ([...sessions.values()].filter(s=>s.status!=='error'&&!s.stopped).length >= 2) throw failure(429,'Two videos are already running. Close one player before starting another.');
    const id = randomUUID();
    const session = {id,folder:path.join(CACHE,id),status:'preparing',phase:'finding-peers',automatic:data.automatic===true,at:Date.now(),subtitles:[],userId:auth.current(req)?.user.id,profileId:auth.currentProfile?.(req)?.id,internalToken:randomBytes(32).toString('hex')};
    sessions.set(id,session);
    session.startupTimer=setTimeout(()=>{if(!fs.existsSync(path.join(session.folder,'segment000000.ts')))failSession(session,'This stream could not start. The connection or peers are unavailable.');},process.env.NODE_ENV==='test'?Number(process.env.NOVA_TEST_STARTUP_TIMEOUT)||45000:45000);
    session.startupTimer.unref();
    prepareSession(session,source.stream,data.quality).catch(error=>failSession(session,error.message||'Unable to prepare this stream.'));
    return json(res,202,{id});
  }
  const match = /^\/api\/session\/([a-f\d-]{36})(?:\/(.*))?$/.exec(url.pathname);
  if (match) {
    const session = sessions.get(match[1]);
    if (!session) throw failure(404,'Playback session has ended.');
    if(auth.enabled && !internalPlayback(req,url,session) && (!auth.current(req) || session.userId!==auth.current(req).user.id)) throw failure(401,'Sign in to access this playback session.');
    if(auth.currentProfile && req.method!=='DELETE' && !internalPlayback(req,url,session) && session.profileId!==auth.currentProfile(req)?.id)throw failure(403,'This playback belongs to another profile.');
    session.at = Date.now();
    if (req.method === 'DELETE') {stopSession(session);return json(res,200,{stopped:true});}
    const asset = match[2];
    if (!asset) {
      const ready = fs.existsSync(path.join(session.folder,'segment000000.ts')) && fs.existsSync(path.join(session.folder,'index.m3u8'));
      if(ready)clearTimeout(session.startupTimer);
      return json(res,200,{id:session.id,status:session.status === 'error' ? 'error' : ready ? 'ready' : session.status,error:session.error,phase:session.phase,playlist:`/api/session/${session.id}/index.m3u8`,peers:session.engine?.swarm?.wires?.length || 0,announced:session.peerAnnounced || 0,downloaded:session.engine?.swarm?.downloaded || 0,subtitles:session.subtitles.map((s,i) => ({label:path.basename(s.name),url:`/api/session/${session.id}/subtitles/${i}.vtt`}))});
    }
    if (asset === 'original' && session.file) return sendFile(req,res,session.file.name,session.file);
    const subtitle = /^subtitles\/(\d+)\.vtt$/.exec(asset);
    if (subtitle && session.subtitles[Number(subtitle[1])]) {
      const chunks = [];
      for await (const chunk of session.subtitles[Number(subtitle[1])].createReadStream()) chunks.push(chunk);
      res.writeHead(200,{'Content-Type':'text/vtt; charset=utf-8'});return res.end(toVtt(Buffer.concat(chunks).toString('utf8')));
    }
    if (!/^(index\.m3u8|segment\d{6}\.ts)$/.test(asset)) throw failure(404,'Asset not found');
    const filename = path.join(session.folder,asset);
    if (!fs.existsSync(filename)) throw failure(404,'Video segment is not ready yet');
    return sendFile(req,res,filename);
  }
  if (!['GET','HEAD'].includes(req.method)) throw failure(405,'Method not allowed');
  if (url.pathname === '/vendor/hls.min.js') {
    const vendored = path.join(ROOT,'vendor/hls.min.js');
    return sendFile(req,res,fs.existsSync(vendored) ? vendored : path.join(ROOT,'node_modules/hls.js/dist/hls.min.js'));
  }
  const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
  if (relative !== '/index.html' && !relative.startsWith('/assets/') && !relative.startsWith('/vendor/')) throw failure(404,'Not found');
  const filename = path.resolve(ROOT,'.'+relative);
  if (!filename.startsWith(ROOT+path.sep) || !fs.existsSync(filename) || !fs.statSync(filename).isFile()) throw failure(404,'Not found');
  sendFile(req,res,filename);
}

const server = http.createServer((req,res) => route(req,res).catch(error => {
  if (!res.headersSent) json(res,error.statusCode || 502,{error:error.statusCode ? error.message : 'The streaming service could not complete this request.'});
  else res.destroy();
}));
const cleanup = setInterval(() => {
  for (const [key,value] of sources) if (value.until < Date.now()) sources.delete(key);
  for (const [key,value] of requests) if (value.until < Date.now()) requests.delete(key);
  for (const session of sessions.values()) if (Date.now()-session.at > 120e3) stopSession(session);
  fsp.statfs(CACHE).then(disk => {
    if (Number(disk.bavail)*Number(disk.bsize) < 1024**3) {
      for (const session of sessions.values()) {
        session.status='error';session.error='The computer has less than 1 GB of free disk space. Playback preparation stopped.';
        session.process?.kill();
  session.probeProcess?.kill();session.engine?.destroy(() => {});
      }
    }
  }).catch(() => {});
},30000).unref();
function shutdown() {clearInterval(cleanup);for (const session of sessions.values()) stopSession(session);server.close();setTimeout(() => process.exit(0),1500).unref();}
if (require.main === module) {
  server.listen(PORT,HOST,() => console.log(`EVUFLIX: http://${HOST}:${PORT}/`));
  server.on('error',error => {console.error(`EVUFLIX could not listen on ${PORT}: ${error.message}`);process.exitCode=1;});
  process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
}
module.exports = {server,parseRange,toVtt,validId,internalPlayback};
