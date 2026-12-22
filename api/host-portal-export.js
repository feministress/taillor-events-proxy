import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const ORIGIN = 'https://www.eventbriteapi.com';
const NY = 'America/New_York';
const localDay = new Intl.DateTimeFormat('en-US', {timeZone:NY, year:'numeric', month:'2-digit', day:'2-digit'});
const EVENT_ID = /^[0-9]{6,20}$/;
const LIVE = new Set(['live','started','ended','completed']);
const CANCELED = new Set(['canceled','cancelled']);
const MAP_VERSION = 'pilot-3';
const MAX_COUNTS = 3;
const KNOWN_LOCATIONS = Object.freeze({
  'lower manhattan':'Lower Manhattan','madame x':'Lower Manhattan','madama x':'Lower Manhattan',
  'the crown':'The Crown','brooklyn':'Brooklyn','bushwick':'Brooklyn','bushwick brooklyn':'Brooklyn',
});
const STANDARD_CLASSES = Object.freeze({
  'general admission':'ga', 'general admission ga':'ga', 'participating sub':'participating',
  'academy':'academy', 'academy member':'academy', 'taillor academy':'academy',
});
const KNOWN_CATEGORIES = new Set(['ga','participating','academy','ignore']);
const MAX_PAGES = 8;
const BUDGET_MS = 8500;

// These are organizer-verified parent IDs, not a general Eventbrite API proxy.
// Aliases are candidate exact classes for a read-only pilot, not a guarantee of coverage.
// Unknown classes force unavailable totals until an organizer verifies the category map.
const SERIES = Object.freeze({
  '1375162822019': Object.freeze({
    query: 'Shutter',
    titles: ['shutter a taillor photoshoot event'],
    publicLocations: KNOWN_LOCATIONS,
    classes: STANDARD_CLASSES,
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
function syncSeriesConfig(env) {
  const raw=env.HOST_PORTAL_ADDITIONAL_SERIES_IDS??'';
  if(typeof raw!=='string'||raw.length>1300)return null;
  const ids=raw?raw.split(',').map(x=>x.trim()):[];
  if(ids.length>64||ids.some(x=>!idValue(x)))return null;
  const all=new Map(Object.entries(SERIES));
  for(const id of ids)if(!all.has(id))all.set(id,{query:null,titles:[],verifyDirect:true,publicLocations:KNOWN_LOCATIONS,classes:STANDARD_CLASSES,classIds:{}});
  const rawMap=env.HOST_PORTAL_CLASS_MAP_JSON??'{}';let map;
  if(typeof rawMap!=='string'||rawMap.length>12000)return null;
  try{map=JSON.parse(rawMap);}catch{return null;}
  if(!map||typeof map!=='object'||Array.isArray(map))return null;
  for(const [id,c] of Object.entries(map)){
    if(!all.has(id)||!c||typeof c!=='object'||Array.isArray(c)||Object.keys(c).some(k=>!['ids','names'].includes(k)))return null;
    const ids=c.ids??{}, names=c.names??{};
    if(!ids||!names||typeof ids!=='object'||typeof names!=='object'||Array.isArray(ids)||Array.isArray(names)||
      Object.entries(ids).some(([k,v])=>!idValue(k)||!KNOWN_CATEGORIES.has(v))||
      Object.entries(names).some(([k,v])=>!k||k!==normalized(k)||k.length>100||!KNOWN_CATEGORIES.has(v)))return null;
    const existing=all.get(id);
    all.set(id,{...existing,classes:{...existing.classes,...names},classIds:{...existing.classIds,...ids}});
  }
  return all;
}
function signCursor(data,secret){
  const text=Buffer.from(JSON.stringify(data)).toString('base64url');
  return text+'.'+createHmac('sha256',secret).update('taillors-eventbrite-page:'+text).digest('base64url');
}
function cursorData(cursor,config,now){
  if(typeof cursor!=='string'||cursor.length>1250||!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor))return null;
  const [data,mac]=cursor.split('.');
  const expected=createHmac('sha256',config.secret).update('taillors-eventbrite-page:'+data).digest();
  const presented=Buffer.from(mac,'base64url');
  if(presented.length!==expected.length||!timingSafeEqual(expected,presented))return null;
  let s;try{s=JSON.parse(Buffer.from(data,'base64url').toString('utf8'));}catch{return null;}
  if(s?.org!==config.org||!Number.isSafeInteger(s?.exp)||s.exp<now.valueOf()||!s?.position)return null;
  const x=s.position;
  if(Object.keys(x).length!==1)return null;
  if(typeof x.continuation==='string'&&x.continuation.length>0&&x.continuation.length<=700)return {continuation:x.continuation};
  return Number.isSafeInteger(x.page)&&x.page>1?{page:x.page}:null;
}
function strictConfig(env){
  const secret=env.HOST_PORTAL_SYNC_SECRET;
  const token=env.EVENTBRITE_TOKEN;
  const org=env.EVENTBRITE_ORG_ID;
  if(typeof secret!=='string'||!/^[A-Za-z0-9_-]{32,240}$/.test(secret)) return null;
  // The pre-auth handler should not disclose whether the Eventbrite connector is configured.
  return {secret, series:syncSeriesConfig(env), token: typeof token==='string'&&token.length>0&&!/[\r\n]/.test(token)?token:null, org:idValue(org)};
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
  if(body.action==='page'&&keys.every(k=>['action','cursor'].includes(k))&&
    (body.cursor===undefined||typeof body.cursor==='string'))return {action:'page',cursor:body.cursor};
  if(typeof body.series_id!=='string'||!idValue(body.series_id))return null;
  if(body.action==='occurrences'&&keys.every(k=>['action','series_id'].includes(k)))return {action:'occurrences',seriesId:body.series_id};
  if(body.action==='class_labels'){
    if(keys.every(k=>['action','series_id','occurrence_id'].includes(k))&&
      typeof body.occurrence_id==='string'&&idValue(body.occurrence_id)&&body.occurrence_id!==body.series_id)
      return {action:'class_labels',seriesId:body.series_id,id:body.occurrence_id};
    if(keys.every(k=>['action','series_id','occurrence_ids'].includes(k))&&Array.isArray(body.occurrence_ids)&&
      body.occurrence_ids.length>0&&body.occurrence_ids.length<=MAX_COUNTS&&
      body.occurrence_ids.every(x=>typeof x==='string'&&idValue(x)&&x!==body.series_id)&&
      new Set(body.occurrence_ids).size===body.occurrence_ids.length)
      return {action:'class_labels',seriesId:body.series_id,ids:body.occurrence_ids};
    return null;
  }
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
    if(meta.continuation.length>700||seen.has(meta.continuation)||meta.continuation===previous?.continuation)throw new UpstreamError('pagination_incomplete');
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
async function validateParent(api,org,id,rule) {
  let parent;
  if(rule.verifyDirect){
    // This route is available only for exact organizer-approved IDs configured on the server.
    // A mismatched or inaccessible parent may never fall back to an organization-wide scan.
    try{parent=await api.get('events/'+id+'/');}catch{return null;}
  }else{
    const events=await api.paginate('organizations/'+org+'/events/','events',{
      name_filter:rule.query??undefined,show_series_parent:'true',status:'live,started,ended,completed',
    });
    const matches=events.filter(e=>idValue(e?.id)===id);
    if(matches.length!==1)return null;
    parent=matches[0];
  }
  const title=validText(parent?.name?.text);
  if(idValue(parent?.id)!==id||!title||!publicEntry(parent)||!LIVE.has(parent.status)||
    parent.is_series!==true||(parent.series_id!=null&&idValue(parent.series_id)!==id)||
    (parent.organization_id!=null&&idValue(parent.organization_id)!==org)||
    (parent.organization?.id!=null&&idValue(parent.organization.id)!==org)||
    (rule.titles.length&&!rule.titles.includes(normalized(title))))return null;
  return {id,title,verified_as_series_parent:true};
}
async function discoverPublic(api,org,now,rules) {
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
      item={id,title,kind:'series_parent',enabled_for_sync:rules.has(id)};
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
function pageRow(e,seriesRules,now,org){
  const id=idValue(e?.id), seriesId=idValue(e?.series_id);
  if(!id||!publicEntry(e)||!LIVE.has(e.status)||normalized(e.name?.text)==='daily service'||
    (e.organization_id!=null&&idValue(e.organization_id)!==org))return null;
  if(seriesId&&seriesId!==id){
    const rule=seriesRules.get(seriesId)??{publicLocations:KNOWN_LOCATIONS};
    const row=occurrence(e,seriesId,rule,now,org);
    return row?{...row,kind:'series_occurrence'}:null;
  }
  // An ID cannot stand in for a series parent if Eventbrite has not positively identified a standalone.
  if(e.is_series!==false||e.series_id!=null)return null;
  const starts=timestamp(e.start?.utc),title=validText(e.name?.text);
  if(!starts||!title||starts.valueOf()<now.valueOf()||newYorkDay(starts)>=endExclusive(now))return null;
  return {id,series_id:id,title,starts_at:starts.toISOString(),public_location:locationLabel(e,{publicLocations:KNOWN_LOCATIONS}),
    is_canceled:false,is_sold_out:officialSoldOut(e),kind:'standalone'};
}
function sanitizedRows(rows, map){
  const out=new Map();
  for(const raw of rows){
    const e=map(raw);if(!e)continue;
    const prior=out.get(e.id);
    if(prior&&JSON.stringify(prior)!==JSON.stringify(e))throw new UpstreamError('conflicting_occurrences');
    out.set(e.id,e);
  }
  return [...out.values()].sort((a,b)=>a.starts_at.localeCompare(b.starts_at)||a.id.localeCompare(b.id));
}
async function exactChild(api,id,parent,rule,now,org){
  const raw=await api.get('events/'+id+'/',{expand:'venue,ticket_availability'});
  const e=occurrence(raw,parent,rule,now,org);
  return e?.id===id?e:null;
}
async function classLabels(api,id,parent,rule,now,org){
  let e;
  try{e=await exactChild(api,id,parent,rule,now,org);}catch(error){if(error?.code==='not_found')return null;throw error;}
  if(!e||e.is_canceled)return null;
  const items=await api.paginate('events/'+id+'/ticket_classes/','ticket_classes');
  const safe=new Map();
  for(const x of items){
    const classId=idValue(x?.id),name=validText(x?.name,160);
    if(!classId||!name)throw new UpstreamError('invalid_class_label');
    if(safe.has(classId)&&safe.get(classId)!==name)throw new UpstreamError('conflicting_class_label');
    safe.set(classId,name);
  }
  return [...safe].map(([id,name])=>({id,name}));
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
    if(!config.token||!config.org||!config.series)return res.status(503).json({error:'sync_unavailable'});
    if(action.seriesId&&!config.series.has(action.seriesId))return res.status(400).json({error:'invalid_request'});
    const at=now(), api=apiClient({fetcher,token:config.token,deadline:clockMs()+BUDGET_MS,clockMs});
    try{
      if(action.action==='discover'){
        const events=await discoverPublic(api,config.org,at,config.series);
        return res.status(200).json({version:MAP_VERSION,events});
      }
      if(action.action==='page'){
        let position=null;
        if(action.cursor!==undefined){
          position=cursorData(action.cursor,config,at);
          if(!position)return res.status(400).json({error:'invalid_cursor'});
        }
        const data=await api.get('organizations/'+config.org+'/events/',{status:'live',order_by:'start_asc',expand:'venue',...(position??{})});
        if(!Array.isArray(data?.events)||data.events.length>250)throw new UpstreamError();
        const next=pageEnd(data.pagination,position,new Set());
        const occurrences=sanitizedRows(data.events,x=>pageRow(x,config.series,at,config.org));
        return res.status(200).json({version:MAP_VERSION,horizon_ends_before_ny:endExclusive(at),occurrences,
          next:next?signCursor({org:config.org,position:next,exp:at.valueOf()+3600000},config.secret):null});
      }
      if(action.action==='series'){
        const out=[];
        // This pilot allows one series; later additions should be explicitly bounded.
        for(const id of Object.keys(SERIES)){
          const s=await validateParent(api,config.org,id,config.series.get(id));if(s)out.push(s);
        }
        return res.status(200).json({version:MAP_VERSION,series:out});
      }
      const id=action.seriesId, rule=config.series.get(id);
      const parent=await validateParent(api,config.org,id,rule);
      if(!parent)return res.status(409).json({error:'series_not_verified'});
      if(action.action==='class_labels'){
        if(action.ids){
          const occurrences=await Promise.all(action.ids.map(async occurrenceId=>{
            try{
              const classes=await classLabels(api,occurrenceId,id,rule,at,config.org);
              return classes?{occurrence_id:occurrenceId,state:'checked',ticket_classes:classes}:{occurrence_id:occurrenceId,state:'unverified'};
            }catch{return {occurrence_id:occurrenceId,state:'unavailable'};}
          }));
          return res.status(200).json({version:MAP_VERSION,series_id:id,occurrences});
        }
        const classes=await classLabels(api,action.id,id,rule,at,config.org);
        if(!classes)return res.status(404).json({error:'occurrence_not_verified'});
        return res.status(200).json({version:MAP_VERSION,series_id:id,occurrence_id:action.id,ticket_classes:classes});
      }
      if(action.action==='counts'){
        const counts=await Promise.all(action.ids.map(x=>oneCount(api,x,id,rule,at,config.org)));
        return res.status(200).json({version:MAP_VERSION,series_id:id,occurrences:counts});
      }
      // Use the production-tested organizer events endpoint. A name filter narrows the
      // scout request only; the provider's exact series_id is the authority for every row.
      const rows=await api.paginate('organizations/'+config.org+'/events/','events',{
        status:'live',order_by:'start_asc',show_series_parent:'false',
        name_filter:rule.query??parent.title,expand:'venue',
      });
      return res.status(200).json({version:MAP_VERSION,series:parent,horizon_ends_before_ny:endExclusive(at),
        occurrences:sanitizedRows(rows,x=>occurrence(x,id,rule,at,config.org))});
    } catch {
      // Upstream responses, headers, URLs, and exception text are intentionally not logged.
      return res.status(502).json({error:'upstream_unavailable'});
    }
  };
}
export default createHandler();

