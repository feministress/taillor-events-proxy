import { createHash, timingSafeEqual } from 'node:crypto';

const ORIGIN = 'https://www.eventbriteapi.com';
const NY = 'America/New_York';
const localDay = new Intl.DateTimeFormat('en-US', {timeZone:NY, year:'numeric', month:'2-digit', day:'2-digit'});
const EVENT_ID = /^[0-9]{6,20}$/;
const LIVE = new Set(['live','started','ended','completed']);
const CANCELED = new Set(['canceled','cancelled']);
const MAP_VERSION = 'pilot-1';
const MAX_COUNTS = 3;
const MAX_PAGES = 8;
const BUDGET_MS = 8500;

// These are organizer-verified parent IDs, not a general Eventbrite API proxy.
// Aliases are candidate exact classes for a read-only pilot, not a guarantee of coverage.
// Unknown classes force unavailable totals until an organizer verifies the category map.
const SERIES = Object.freeze({
  '1375162822019': Object.freeze({
    query: 'Shutter',
    titles: ['shutter a taillor photoshoot event'],
    publicLocations: Object.freeze({'lower manhattan':'Lower Manhattan','madame x':'Lower Manhattan','madama x':'Lower Manhattan'}),
    classes: Object.freeze({
      'general admission':'ga', 'general admission ga':'ga',
      'participating sub':'participating',
      'academy':'academy', 'academy member':'academy', 'taillor academy':'academy',
    }),
    classIds: Object.freeze({}),
  }),
});

class UpstreamError extends Error {
  constructor(code='upstream_unavailable'){super(code);this.code=code;}
}
function normalized(s) {
  return typeof s==='string'?s.normalize('NFKD').replace(/\p{Diacritic}/gu,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim():'';
}
function idValue(x) {
  const s=typeof x==='string'?x:typeof x==='number'&&Number.isSafeInteger(x)?String(x):'';
  return EVENT_ID.test(s)?s:null;
}
function validText(s,max=200) {
  return typeof s==='string'&&s.trim().length>0&&s.trim().length<=max? s.trim():null;
}
function authMatch(header, secret) {
  if(typeof header!=='string'||header.length>260||!header.startsWith('Bearer '))return false;
  const provided=header.slice(7);
  if(!/^[A-Za-z0-9_-]{32,240}$/.test(provided))return false;
  const digest=s=>createHash('sha256').update(s,'utf8').digest();
  return timingSafeEqual(digest(provided),digest(secret));
}
function strictConfig(env){
  const secret=env.HOST_PORTAL_SYNC_SECRET;
  const token=env.EVENTBRITE_TOKEN;
  const org=env.EVENTBRITE_ORG_ID;
  if(typeof secret!=='string'||!/^[A-Za-z0-9_-]{32,240}$/.test(secret)) return null;
  // The pre-auth handler should not disclose whether the Eventbrite connector is configured.
  return {secret, token: typeof token==='string'&&token.length>0&&!/[\r\n]/.test(token)?token:null, org:idValue(org)};
}
function parseBody(req) {
  if(!String(req.headers?.['content-type']??'').toLowerCase().startsWith('application/json'))return null;
  const n=req.headers?.['content-length'];
  if(n!==undefined&&(!/^[0-9]{1,6}$/.test(String(n))||Number(n)>2000))return null;
  let body=req.body;
  if(typeof body==='string'){if(body.length>2000)return null;try{body=JSON.parse(body)}catch{return null}}
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length>4)return null;
  return body;
}
function input(body) {
  if(!body)return null;
  const keys=Object.keys(body);
  if(['series','discover'].includes(body.action)&&keys.length===1)return {action:body.action};
  if(typeof body.series_id!=='string'||!Object.hasOwn(SERIES,body.series_id))return null;
  if(body.action==='occurrences'&&keys.every(k=>['action','series_id'].includes(k)))return {action:'occurrences',seriesId:body.series_id};
  if(body.action!=='counts'||!keys.every(k=>['action','series_id','occurrence_ids'].includes(k))||
    !Array.isArray(body.occurrence_ids)||!body.occurrence_ids.length||body.occurrence_ids.length>MAX_COUNTS||
    body.occurrence_ids.some(x=>typeof x!=='string'||!idValue(x)||x===body.series_id)||
    new Set(body.occurrence_ids).size!==body.occurrence_ids.length)return null;
  return {action:'counts',seriesId:body.series_id,ids:body.occurrence_ids};
}
function newYorkDay(date) {
  const p=Object.fromEntries(localDay.formatToParts(date).map(({type,value})=>[type,value]));
  return p.year+'-'+p.month+'-'+p.day;
}
function endExclusive(now) {
  const [y,m,d]=newYorkDay(now).split('-').map(Number);
  const lastDayOfTargetMonth=new Date(Date.UTC(y,m+6,0)).getUTCDate();
  return new Date(Date.UTC(y,m-1+6,Math.min(d,lastDayOfTargetMonth)+1)).toISOString().slice(0,10);
}
function timestamp(s) {
  if(typeof s!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(s))return null;
  const d=new Date(s);
  // JS Date silently normalizes impossible dates, so compare the provider's UTC components back.
  return Number.isFinite(d.valueOf())&&d.toISOString().slice(0,19)===s.slice(0,19)?d:null;
}
function publicEntry(e) {
  if(!e||e.listed!==true||e.invite_only!==false||e.hide_start_date!==false||
     e.is_private===true||e.private===true||e.is_password_protected===true||e.password ||
     (e.visibility!==undefined&&!['public','listed'].includes(normalized(e.visibility))))return false;
  let u;try{u=new URL(e.url)}catch{return false;}
  return u.protocol==='https:'&&!u.username&&!u.password&&
    ['www.eventbrite.com','eventbrite.com'].includes(u.hostname)&&u.pathname.startsWith('/e/');
}
function locationLabel(e, config) {
  if(e.online_event===true)return 'Online';
  const n=normalized(e.venue?.name);
  return Object.hasOwn(config.publicLocations,n)?config.publicLocations[n]:null;
}
function officialSoldOut(e) {
  // A false 'has_available_tickets' can also mean sales haven't opened or have ended.
  // Only accept a distinct event-level signal, never infer it from configured classes.
  const vals=[e.ticket_availability?.is_sold_out,e.ticket_availability?.sold_out];
  const flags=vals.filter(v=>typeof v==='boolean');
  return flags.length>0&&flags.every(v=>v===flags[0])?flags[0]:null;
}
function occurrence(e, seriesId, config, now, org) {
  const id=idValue(e?.id), parent=idValue(e?.series_id);
  if(!id||!parent||parent!==seriesId||id===seriesId||!publicEntry(e))return null;
  if(e.organization_id!=null&&idValue(e.organization_id)!==org)return null;
  if(!LIVE.has(e.status)&&!CANCELED.has(e.status))return null;
  const start=timestamp(e.start?.utc), title=validText(e.name?.text);
  if(!title||!start||start.valueOf()<now.valueOf()||newYorkDay(start)>=endExclusive(now))return null;
  const isCanceled=CANCELED.has(e.status);
  return {id,series_id:seriesId,title,starts_at:start.toISOString(),public_location:locationLabel(e,config),
    is_canceled:isCanceled,is_sold_out:isCanceled?null:officialSoldOut(e)};
}
function pageEnd(meta, previous, seen) {
  if(!meta||typeof meta!=='object')throw new UpstreamError('pagination_unknown');
  if(typeof meta.continuation==='string'&&meta.continuation.length>0&&meta.has_more_items!==false){
    if(meta.continuation.length>700||seen.has(meta.continuation))throw new UpstreamError('pagination_incomplete');
    seen.add(meta.continuation);return {continuation:meta.continuation};
  }
  const n=meta.page_number, count=meta.page_count;
  if(Number.isSafeInteger(n)&&Number.isSafeInteger(count)&&n>0&&count>=0&&n<count&&meta.has_more_items!==false){
    if(previous&&previous.page===n+1)throw new UpstreamError('pagination_incomplete');
    return {page:n+1};
  }
  if(meta.has_more_items===false||(Number.isSafeInteger(n)&&Number.isSafeInteger(count)&&n>=count&&meta.has_more_items!==true))return null;
  throw new UpstreamError('pagination_unknown');
}
function apiClient({fetcher,token,deadline,clockMs}) {
  async function get(path, params={}) {
    const remaining=deadline-clockMs();
    if(remaining<=100)throw new UpstreamError('deadline');
    const u=new URL('/v3/'+path,ORIGIN);
    if(u.origin!==ORIGIN)throw new UpstreamError();
    for(const [k,v] of Object.entries(params))if(v!==undefined&&v!==null)u.searchParams.set(k,String(v));
    let r;try {
      r=await fetcher(u,{method:'GET',redirect:'error',headers:{Authorization:'Bearer '+token,Accept:'application/json'},signal:AbortSignal.timeout(Math.min(4000,remaining))});
    } catch {throw new UpstreamError()}
    if(r.status===404)throw new UpstreamError('not_found');
    if(!r.ok)throw new UpstreamError(r.status===429?'upstream_rate_limit':'upstream_unavailable');
    try {return await r.json()}catch{throw new UpstreamError()}
  }
  async function paginate(path,key,params={}) {
    const all=[], seen=new Set();let cursor=null;
    for(let i=0;i<MAX_PAGES;i++){
      const data=await get(path,{...params,...(cursor??{})});
      if(!Array.isArray(data?.[key])||data[key].length>250)throw new UpstreamError();
      all.push(...data[key]);
      cursor=pageEnd(data.pagination,cursor,seen);
      if(!cursor)return all;
    }
    throw new UpstreamError('pagination_incomplete');
  }
  return {get,paginate};
}
async function validateParent(api,org,id) {
  const rule=SERIES[id];
  const events=await api.paginate('organizations/'+org+'/events/','events',{
    name_filter:rule.query, show_series_parent:'true', status:'live,started,ended,completed',
  });
  const matches=events.filter(e=>idValue(e?.id)===id);
  const parent=matches[0];
  if(matches.length!==1||!publicEntry(parent)||!LIVE.has(parent.status)||
    parent.is_series!==true||(parent.series_id!=null&&idValue(parent.series_id)!==id)||
    (parent.organization_id!=null&&idValue(parent.organization_id)!==org)||
    !rule.titles.includes(normalized(parent.name?.text)))return null;
  return {id,title:validText(parent.name.text),verified_as_series_parent:true};
}
async function discoverPublic(api,org,now) {
  const source=await api.paginate('organizations/'+org+'/events/','events',{
    show_series_parent:'true',status:'live,started',order_by:'start_asc',
  });
  const rows=new Map(), conflicts=new Set();
  for(const e of source){
    const id=idValue(e?.id),title=validText(e?.name?.text);
    if(!id||!title||normalized(title)==='daily service'||!publicEntry(e)||!LIVE.has(e.status)||
      (e.organization_id!=null&&idValue(e.organization_id)!==org))continue;
    let item;
    if(e.is_series===true&&(e.series_id==null||idValue(e.series_id)===id)){
      item={id,title,kind:'series_parent',enabled_for_sync:Object.hasOwn(SERIES,id)};
    }else if(e.is_series===false&&e.series_id==null){
      const start=timestamp(e.start?.utc);
      if(!start||start.valueOf()<now.valueOf()||newYorkDay(start)>=endExclusive(now))continue;
      item={id,title,kind:'standalone',starts_at:start.toISOString(),enabled_for_sync:false};
    }else continue;
    const prior=rows.get(id);
    if(prior&&JSON.stringify(prior)!==JSON.stringify(item))conflicts.add(id);
    rows.set(id,item);
  }
  if(conflicts.size)throw new UpstreamError('conflicting_discovery');
  return [...rows.values()].sort((a,b)=>a.title.localeCompare(b.title)||a.id.localeCompare(b.id));
}
function aggregateClasses(items,config) {
  const buckets={ga:0,participating:0,academy:0};
  const present=new Set(), bad=new Set(), byId=new Map();let unmapped=0;
  const known=new Set([...Object.keys(buckets),'ignore']);
  for(const item of items){
    const id=idValue(item?.id), label=normalized(item?.name);
    const byClassId=id&&Object.hasOwn(config.classIds,id)?config.classIds[id]:undefined;
    const byName=Object.hasOwn(config.classes,label)?config.classes[label]:undefined;
    const category=byClassId??byName;
    if(!known.has(category)|| (byClassId&&byName&&byName!==byClassId)){unmapped++;continue;}
    if(category==='ignore')continue;
    const q=item?.quantity_sold;
    present.add(category);
    if(!id||!Number.isSafeInteger(q)||q<0){bad.add(category);continue;}
    const last=byId.get(id);
    if(last){
      if(last.category!==category||last.q!==q){bad.add(category);bad.add(last.category)}
      continue;
    }
    byId.set(id,{category,q});
    buckets[category]+=q;
    if(!Number.isSafeInteger(buckets[category]))bad.add(category);
  }
  const get=k=>unmapped||bad.has(k)||!present.has(k)?null:buckets[k];
  return {ga_count:get('ga'),participating_sub_count:get('participating'),academy_count:get('academy'),unmapped_class_count:unmapped,
    mapping_incomplete:unmapped>0||bad.size>0||present.size!==3};
}
async function oneCount(api,occurrenceId,seriesId,config,now,org) {
  let raw;
  try{raw=await api.get('events/'+occurrenceId+'/',{expand:'venue,ticket_availability'});}catch(e){
    return {id:occurrenceId,state:e?.code==='not_found'?'unverified':'unavailable'};
  }
  const event=occurrence(raw,seriesId,config,now,org);
  if(!event||event.id!==occurrenceId)return {id:occurrenceId,state:'unverified'};
  if(event.is_canceled)return {...event,state:'canceled',ga_count:null,participating_sub_count:null,academy_count:null,counts_checked_at:null};
  try{
    const tickets=await api.paginate('events/'+event.id+'/ticket_classes/','ticket_classes');
    return {...event,state:'checked',...aggregateClasses(tickets,config),counts_checked_at:now.toISOString()};
  } catch {
    return {...event,state:'unavailable',ga_count:null,participating_sub_count:null,academy_count:null,counts_checked_at:null};
  }
}
export function createHandler({env=process.env,fetcher=fetch,now=()=>new Date(),clockMs=Date.now}={}) {
  return async function handler(req,res) {
    res.setHeader('Cache-Control','private, no-store, max-age=0');
    res.setHeader('X-Content-Type-Options','nosniff');
    if(req.method!=='POST'){
      res.setHeader('Allow','POST');return res.status(405).json({error:'method_not_allowed'});
    }
    const config=strictConfig(env);
    if(!config||!authMatch(req.headers?.authorization,config.secret))return res.status(401).json({error:'unauthorized'});
    const action=input(parseBody(req));
    if(!action)return res.status(400).json({error:'invalid_request'});
    if(!config.token||!config.org)return res.status(503).json({error:'sync_unavailable'});
    const at=now(), api=apiClient({fetcher,token:config.token,deadline:clockMs()+BUDGET_MS,clockMs});
    try{
      if(action.action==='discover'){
        const events=await discoverPublic(api,config.org,at);
        return res.status(200).json({version:MAP_VERSION,events});
      }
      if(action.action==='series'){
        const out=[];
        // This pilot allows one series; later additions should be explicitly bounded.
        for(const id of Object.keys(SERIES)){
          const s=await validateParent(api,config.org,id);if(s)out.push(s);
        }
        return res.status(200).json({version:MAP_VERSION,series:out});
      }
      const id=action.seriesId, rule=SERIES[id];
      const parent=await validateParent(api,config.org,id);
      if(!parent)return res.status(409).json({error:'series_not_verified'});
      if(action.action==='counts'){
        const counts=await Promise.all(action.ids.map(x=>oneCount(api,x,id,rule,at,config.org)));
        return res.status(200).json({version:MAP_VERSION,series_id:id,occurrences:counts});
      }
      const rows=await api.paginate('series/'+id+'/events/','events',{
        order_by:'start_asc','start_date.range_start':at.toISOString(),'start_date.range_end':endExclusive(at)+'T12:00:00Z',
        expand:'venue,ticket_availability',
      });
      const out=new Map(), removed=new Set();
      for(const r of rows){
        const e=occurrence(r,id,rule,at,config.org);if(!e)continue;
        const prior=out.get(e.id);
        if(prior&&JSON.stringify(prior)!==JSON.stringify(e))removed.add(e.id);
        out.set(e.id,e);
      }
      // A conflicting duplicate means the sync cannot safely reconcile this series.
      if(removed.size)throw new UpstreamError('conflicting_occurrences');
      return res.status(200).json({version:MAP_VERSION,series:parent,horizon_ends_before_ny:endExclusive(at),
        occurrences:[...out.values()].sort((a,b)=>a.starts_at.localeCompare(b.starts_at)||a.id.localeCompare(b.id))});
    } catch {
      // Upstream responses, headers, URLs, and exception text are intentionally not logged.
      return res.status(502).json({error:'upstream_unavailable'});
    }
  };
}
export default createHandler();

