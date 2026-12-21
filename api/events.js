const easternDay = new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
const publicHistoryStatuses = new Set(['ended','completed','started','live']);
function archiveWindow(now = new Date()){
  const p = Object.fromEntries(easternDay.formatToParts(now).map(({type,value}) => [type,value]));
  const today = p.year+'-'+p.month+'-'+p.day;
  const first = new Date(Date.UTC(Number(p.year),Number(p.month)-1-6,1)).toISOString().slice(0,10);
  return {today,first};
}
function isMadameXVenue(venue, title, start){
  const name = String(venue ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim().replace(/\s+/g,' ');
  if(/^(madame|madama) x(?: nyc| new york)?$/.test(name)) return true;
  if(!['lower manhattan','10012'].includes(name)) return false;
  const day = new Date(String(start ?? '').slice(0,10)+'T12:00:00Z').getUTCDay();
  if(day!==0 && day!==5) return false;
  const event = String(title ?? '').toLowerCase().replace(/&amp;/g,'&').trim();
  return /^(?:drawminatrix|kneel\s*(?:&|and)\s*tell|humiliation nation|taillor happy hour mixer|bedroom ties|so tiny|impact 101|shutter|sapphic happy hour)\b/.test(event);
}
function historicalEntry(ev, window){
  const start=ev.start?.local;
  const day=typeof start==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(start) ? start.slice(0,10) : '';
  if(!day || day<window.first || day>=window.today || !publicHistoryStatuses.has(ev.status) ||
     ev.listed!==true || ev.invite_only!==false || ev.password || ev.hide_start_date!==false ||
     ev.name?.text==='Daily Service' || !ev.name?.text || !ev.id || (ev.is_series===true && (!ev.series_id || String(ev.series_id)===String(ev.id)))) return null;
  let url;
  try{url=new URL(ev.url);}catch{return null;}
  if(url.protocol!=='https:' || !['www.eventbrite.com','eventbrite.com'].includes(url.hostname) ||
     !url.pathname.startsWith('/e/') || url.username || url.password) return null;
  return {id:String(ev.id),title:ev.name.text,start,url:url.origin+url.pathname,...(isMadameXVenue(ev.venue?.name,ev.name?.text,start) ? {madameX:true} : {})};
}
async function serveHistory(res, token, orgId){
  res.setHeader('Access-Control-Allow-Origin','*');
  if(!token || !orgId) return res.status(503).json({error:'Archive unavailable'});
  const window=archiveWindow(), entries=new Map();
  let continuation=null;
  const counts={pages:0,returned:0,inWindow:0,eligible:0,listed:{true:0,false:0,missing:0},inviteOnly:{true:0,false:0,missing:0},hideStart:{true:0,false:0,missing:0},series:0,child:0};
  const countFlag=(t,x)=>{ t[x===true?'true':x===false?'false':'missing']++; };
  for(let page=0; page<15; page++){
    const url=new URL('https://www.eventbriteapi.com/v3/organizations/'+encodeURIComponent(orgId)+'/events/');
    url.search=new URLSearchParams({status:'live,started,ended,completed',order_by:'start_desc',time_filter:'past',page_size:'50',expand:'venue'});
    if(continuation) url.searchParams.set('continuation',continuation);
    const upstream=await fetch(url,{headers:{Authorization:'Bearer '+token}});
    if(!upstream.ok) return res.status(502).json({error:'Event archive unavailable'});
    const data=await upstream.json(), events=data.events;
    if(!Array.isArray(events)) return res.status(502).json({error:'Event archive unavailable'});
    counts.pages++;
    counts.returned+=events.length;
    for(const ev of events){
      const day=ev.start?.local?.slice(0,10);
      if(!day||day<window.first||day>=window.today) continue;
      counts.inWindow++;
      countFlag(counts.listed,ev.listed);
      countFlag(counts.inviteOnly,ev.invite_only);
      countFlag(counts.hideStart,ev.hide_start_date);
      if(ev.is_series===true) counts.series++;
      if(ev.series_id) counts.child++;
      const event=historicalEntry(ev,window);
      if(event) entries.set(event.id,event);
    }
    if(events.at(-1)?.start?.local?.slice(0,10)<window.first) break;
    const next=data.pagination?.has_more_items ? data.pagination?.continuation : null;
    if(!next || continuation===next) break;
    continuation=next;
  }
  res.setHeader('Cache-Control','s-maxage=600, stale-while-revalidate=60');
  counts.eligible=entries.size;
  console.info('Calendar archive counts',JSON.stringify(counts));
  return res.status(200).json({history:[...entries.values()]});
}

async function serveBatch(req,res,token,orgId){
  res.setHeader('Access-Control-Allow-Origin','*');
  if(!token || !orgId) return res.status(503).json({error:'Events unavailable'});
  const cursor=req.query?.cursor;
  if(cursor!==undefined && (typeof cursor!=='string' || cursor.length>512))
    return res.status(400).json({error:'Invalid page cursor'});
  const url=new URL('https://www.eventbriteapi.com/v3/organizations/'+encodeURIComponent(orgId)+'/events/');
  url.search=new URLSearchParams({status:'live',order_by:'start_asc',expand:'venue'});
  if(cursor) url.searchParams.set('continuation',cursor);
  const upstream=await fetch(url,{headers:{Authorization:'Bearer '+token}});
  if(!upstream.ok) return res.status(502).json({error:'Event page unavailable'});
  const data=await upstream.json();
  if(!Array.isArray(data.events)) return res.status(502).json({error:'Event page unavailable'});
  const events=data.events.filter(ev=>ev.name?.text!=='Daily Service').map(ev=>({
    id:ev.id,name:{text:ev.name?.text},start:{local:ev.start?.local},
    venue:{name:ev.venue?.name},online_event:ev.online_event,
    url:ev.url,summary:ev.summary,logo:{url:ev.logo?.url||ev.logo?.original?.url}
  }));
  const reported=data.pagination?.has_more_items ? data.pagination?.continuation : null;
  const next=typeof reported==='string' && reported.length<=512 && reported!==cursor ? reported : null;
  res.setHeader('Cache-Control','s-maxage=300, stale-while-revalidate=60');
  return res.status(200).json({events,next});
}

export default async function handler(req, res) {
  const token = process.env.EVENTBRITE_TOKEN;
  const orgId = process.env.EVENTBRITE_ORG_ID;
  if(req.query?.batch==='1'){
    try { return await serveBatch(req,res,token,orgId); }
    catch { return res.status(502).json({error:'Event page unavailable'}); }
  }
  if(req.query?.history==='1'){
    try { return await serveHistory(res,token,orgId); }
    catch { return res.status(502).json({error:'Event archive unavailable'}); }
  }

  let events = [];
  let continuation = null;
  let pageCount = 0;
  const maxPages = 10; // safety cap, ~500 events

  do {
    let url = `https://www.eventbriteapi.com/v3/organizations/${orgId}/events/?token=${token}&expand=venue&status=live&order_by=start_asc`;
    if (continuation) url += `&continuation=${continuation}`;

    const ebRes = await fetch(url);
    const data = await ebRes.json();

    events = events.concat(data.events || []);
    continuation = data.pagination?.has_more_items ? data.pagination.continuation : null;
    pageCount++;
  } while (continuation && pageCount < maxPages);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 's-maxage=600');
  res.status(200).json({ events });
}
