const {randomUUID}=require('node:crypto');

function createSubtitleService({base=process.env.EVUFLIX_SUBTITLE_PROVIDER || 'https://opensubtitles-v3.strem.io', fetcher=fetch}={}) {
  const files=new Map(),cache=new Map();
  async function list(type,id) {
    const key=`${type}/${id}`;
    const prior=cache.get(key);
    if(prior?.until>Date.now()) return prior.promise;
    const promise=(async()=>{
      const response=await fetcher(`${base}/subtitles/${type}/${encodeURIComponent(id)}.json`,{signal:AbortSignal.timeout(18000)});
      if(!response.ok) throw Error('Subtitle search is temporarily unavailable. You can still load an SRT or VTT file.');
      const data=await response.json();
      const seen=new Set(),result=[];
      for(const entry of (data.subtitles || []).slice(0,300)) {
        let url;try{url=new URL(entry.url);}catch{continue;}
        if(url.protocol!=='https:' || url.username || url.password) continue;
        if(seen.has(url.href)) continue;
        seen.add(url.href);
        const token=randomUUID();
        files.set(token,{url:url.href,until:Date.now()+30*60e3});
        result.push({key:token,lang:String(entry.lang || 'und').slice(0,12),release:String(entry.movieReleaseName || entry.subtitleFileName || '').slice(0,180),url:`/api/subtitle/${token}`});
      }
      while(files.size>2000) files.delete(files.keys().next().value);
      while(cache.size>100) cache.delete(cache.keys().next().value);
      return result;
    })().catch(error=>{cache.delete(key);throw error;});
    cache.set(key,{promise,until:Date.now()+10*60e3});
    return promise;
  }
  async function download(token) {
    const entry=files.get(token);
    if(!entry || entry.until<Date.now()) throw Object.assign(Error('This subtitle link expired. Reopen the title to search again.'),{statusCode:410});
    const response=await fetcher(entry.url,{signal:AbortSignal.timeout(20000)});
    if(!response.ok) throw Error('This subtitle file could not be downloaded. Choose another version.');
    const chunks=[];let size=0;
    for await(const chunk of response.body) {
      size+=chunk.length;
      if(size>4*1024*1024) {await response.body.cancel?.().catch(()=>{});throw Error('Subtitle file is too large.');}
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/,'');
  }
  return {list,download};
}
module.exports={createSubtitleService};
