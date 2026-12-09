/* Resolve artwork by exact IMDb identity; never borrow another title's poster. */
function createArtworkService({fetcher=fetch}={}) {
  const cache=new Map();
  async function lookup(type,id) {
    if(!['movie','series'].includes(type) || !/^tt\d{1,12}$/.test(id)) throw Object.assign(Error('Invalid artwork identifier'),{statusCode:400});
    const key=`${type}/${id}`,prior=cache.get(key);
    if(prior && prior.until>Date.now()) return prior.promise;
    const promise=(async()=>{
      const read=async url=>{try{const r=await fetcher(url,{signal:AbortSignal.timeout(6500)});return r.ok?await r.json():{};}catch{return {};}};
      const [imdb,details]=await Promise.all([
        read(`https://v2.sg.media-imdb.com/suggestion/t/${id}.json`),
        read(`https://v3-cinemeta.strem.io/meta/${type}/${id}.json`)
      ]);
      const urls=[imdb.d?.find(item=>item.id===id)?.i?.imageUrl,details.meta?.poster,details.meta?.background];
      return {images:[...new Set(urls.filter(value=>{
        try {const u=new URL(value);return u.protocol==='https:' && !u.username && !u.password;}catch{return false;}
      }))]};
    })();
    if(cache.size>=1500) cache.delete(cache.keys().next().value);
    cache.set(key,{until:Date.now()+30*60e3,promise});
    return promise;
  }
  return {lookup};
}
module.exports={createArtworkService};
