import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const root = fileURLToPath(new URL('./public/', import.meta.url));
const port = Number(process.env.PORT || 3000);
const databaseUrl = process.env.DATABASE_URL || '';
const supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'board-photos';

let pool = null;
const memory = { harvest: [], posts: [], comments: [], plantings: [], visits: [] };

async function initDb() {
  if (!databaseUrl) {
    console.warn('DATABASE_URL is not set; using in-memory storage (local test only).');
    return;
  }
  const { default: pg } = await import('pg');
  pool = new pg.Pool({
    connectionString: databaseUrl,
    ssl: databaseUrl.includes('supabase') ? { rejectUnauthorized: false } : undefined,
    max: 5,
  });
  await pool.query(`
    create table if not exists harvest_reports (
      id bigserial primary key,
      device_id text not null,
      prefecture text not null default '',
      city text not null default '',
      lat double precision,
      lng double precision,
      crop text not null,
      year int not null,
      season text not null check (season in ('spring','autumn')),
      result text not null check (result in ('good','normal','bad')),
      nickname text not null default '',
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique(device_id, crop, year, season)
    );
    create table if not exists board_posts (
      id bigserial primary key,
      device_id text not null default '',
      nickname text not null default '',
      prefecture text not null default '',
      city text not null default '',
      lat double precision,
      lng double precision,
      body text not null,
      animal text check (animal in ('bear','boar')),
      photo_url text,
      created_at timestamptz not null default now()
    );
    create table if not exists board_comments (
      id bigserial primary key,
      post_id bigint not null references board_posts(id) on delete cascade,
      device_id text not null default '',
      nickname text not null default '',
      prefecture text not null default '',
      city text not null default '',
      body text not null,
      photo_url text,
      created_at timestamptz not null default now()
    );
    create table if not exists planting_reports (
      id bigserial primary key,
      device_id text not null default '',
      prefecture text not null default '',
      city text not null default '',
      lat double precision,
      lng double precision,
      crop text not null,
      planted_on date not null default current_date,
      created_at timestamptz not null default now()
    );
    create table if not exists site_visits (
      id bigserial primary key,
      device_id text not null default '',
      page text not null default '',
      day date not null default (now() at time zone 'Asia/Tokyo')::date,
      created_at timestamptz not null default now(),
      unique(device_id, page, day)
    );
    create index if not exists harvest_reports_geo_idx on harvest_reports(lat,lng);
    create table if not exists pin_numbers (
      device_id text primary key,
      pin_no bigserial unique not null,
      message text not null default '',
      created_at timestamptz not null default now()
    );
    alter table pin_numbers add column if not exists message text not null default '';
    delete from pin_numbers p
      where not exists (select 1 from harvest_reports h where h.device_id = p.device_id);
    with missing as (
      select device_id, row_number() over (order by min_id) as rn
      from (select device_id, min(id) as min_id from harvest_reports group by device_id) s
      where not exists (select 1 from pin_numbers p where p.device_id = s.device_id)
    ), unused as (
      select n, row_number() over (order by n) as rn
      from generate_series(1, (select count(*) from pin_numbers) + (select count(*) from missing)) n
      where not exists (select 1 from pin_numbers p where p.pin_no = n)
    )
    insert into pin_numbers(device_id, pin_no)
      select m.device_id, u.n from missing m join unused u on u.rn = m.rn
      on conflict(device_id) do nothing;
    create index if not exists board_posts_geo_idx on board_posts(lat,lng,created_at desc);
    create table if not exists climate_cache (
      cache_key text primary key,
      data jsonb not null,
      created_at timestamptz not null default now()
    );
  `);
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 2_500_000) throw new Error('payload too large');
  }
  return body ? JSON.parse(body) : {};
}

function clean(value, max) {
  return String(value ?? '').trim().slice(0, max);
}
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function distanceKm(aLat, aLng, bLat, bLng) {
  if ([aLat,aLng,bLat,bLng].some(v => v === null || v === undefined)) return Infinity;
  const rad = x => x * Math.PI / 180;
  const dLat = rad(bLat-aLat), dLng = rad(bLng-aLng);
  const h = Math.sin(dLat/2)**2 + Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1-h));
}
function inRadius(row, lat, lng, radius) {
  if (!radius || radius >= 10000) return true;
  return distanceKm(lat, lng, row.lat, row.lng) <= radius;
}

// Pin numbers belong to a person (device), not to a crop or area.
// A number is freed when that person no longer has any harvest post,
// so deleting a test post lets the next real poster take that number.
async function ensurePinNumber(db, deviceId) {
  await db.query(`delete from pin_numbers p
    where not exists (select 1 from harvest_reports h where h.device_id = p.device_id)`);
  await db.query(`insert into pin_numbers(device_id, pin_no)
    select $1, n
    from generate_series(1, (select coalesce(max(pin_no), 0) + 1 from pin_numbers)) n
    where not exists (select 1 from pin_numbers p where p.pin_no = n)
    order by n limit 1
    on conflict(device_id) do nothing`, [deviceId]);
}

async function uploadPhoto(dataUrl) {
  if (!dataUrl) return null;
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new Error('invalid photo');
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length > 1_500_000) throw new Error('photo too large');
  if (!supabaseUrl || !serviceKey) return dataUrl; // local/dev fallback; production should set Supabase env vars
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const path = `${new Date().toISOString().slice(0,10)}/${crypto.randomUUID()}.${ext}`;
  // Create bucket if needed (ignore "already exists" errors).
  await fetch(`${supabaseUrl}/storage/v1/bucket`, {
    method: 'POST',
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id: bucket, name: bucket, public: true }),
  }).catch(() => {});
  const response = await fetch(`${supabaseUrl}/storage/v1/object/${bucket}/${path}`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      authorization: `Bearer ${serviceKey}`,
      'content-type': `image/${match[1]}`,
      'x-upsert': 'false',
    },
    body: bytes,
  });
  if (!response.ok) throw new Error(`photo upload failed: ${response.status}`);
  return `${supabaseUrl}/storage/v1/object/public/${bucket}/${path}`;
}

async function getState(params) {
  const lat = num(params.get('lat')), lng = num(params.get('lng'));
  const radius = num(params.get('radius')) || 10;
  const year = num(params.get('year')) || new Date().getFullYear();
  let harvest, posts, comments, plantings, pins = [];
  if (pool) {
    harvest = (await pool.query('select h.*, coalesce(p.pin_no,0) as pin_no, p.message as pin_message from harvest_reports h left join pin_numbers p on p.device_id=h.device_id where h.year=$1 order by h.updated_at desc', [year])).rows;
    posts = (await pool.query('select * from board_posts order by created_at desc limit 200')).rows;
    comments = (await pool.query('select * from board_comments order by created_at asc limit 1000')).rows;
    plantings = (await pool.query('select * from planting_reports order by planted_on desc limit 200')).rows;
    const pinRows = (await pool.query('select p.pin_no, h.* from pin_numbers p join harvest_reports h on h.device_id=p.device_id order by p.pin_no, h.updated_at desc, h.id desc')).rows;
    const pinMap = new Map();
    for (const r of pinRows) {
      if (!pinMap.has(r.device_id)) pinMap.set(r.device_id, { ...r, posts: [] });
      pinMap.get(r.device_id).posts.push({ crop: r.crop, year: r.year, season: r.season, result: r.result });
    }
    pins = [...pinMap.values()];
  } else {
    harvest = memory.harvest.filter(r => r.year === year);
    posts = [...memory.posts].reverse();
    comments = memory.comments;
    plantings = [...memory.plantings].reverse();
  }
  if (!pool) { const seen=new Map(); for (const r of [...memory.harvest].sort((a,b)=>(Number(a.id)||0)-(Number(b.id)||0))) if(!seen.has(r.device_id)) seen.set(r.device_id, seen.size+1); harvest = harvest.map(r=>({...r, pin_no: seen.get(r.device_id)||0})); }
  harvest = harvest.filter(r => inRadius(r, lat, lng, radius));
  posts = posts.filter(r => inRadius(r, lat, lng, radius)).slice(0, 100);
  plantings = plantings.filter(r => inRadius(r, lat, lng, radius)).slice(0, 50);
  const postIds = new Set(posts.map(p => String(p.id)));
  comments = comments.filter(c => postIds.has(String(c.post_id)));
  if (!pool) { const seen=new Map(); for (const r of [...memory.harvest].sort((a,b)=>(Number(a.id)||0)-(Number(b.id)||0))) if(!seen.has(r.device_id)) seen.set(r.device_id, seen.size+1);
    const latest=new Map(); for (const r of memory.harvest) { if(!latest.has(r.device_id)) latest.set(r.device_id, {...r, pin_no: seen.get(r.device_id)||0, posts: []}); latest.get(r.device_id).posts.push({crop:r.crop,year:r.year,season:r.season,result:r.result}); }
    pins=[...latest.values()].sort((a,b)=>a.pin_no-b.pin_no); }
  return { harvest, posts, comments, plantings, pins, serverTime: new Date().toISOString() };
}

async function createHarvest(input) {
  const row = {
    device_id: clean(input.deviceId, 80),
    prefecture: clean(input.prefecture, 40),
    city: clean(input.city, 60),
    lat: num(input.lat), lng: num(input.lng),
    crop: clean(input.crop, 40),
    year: num(input.year) || new Date().getFullYear(),
    season: input.season === 'autumn' ? 'autumn' : 'spring',
    result: ['good','normal','bad'].includes(input.result) ? input.result : null,
    nickname: clean(input.nickname, 10),
  };
  if (!row.device_id || !row.crop || !row.result) throw new Error('missing harvest fields');
  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock(918273)');
      await ensurePinNumber(client, row.device_id);
      const { rows } = await client.query(`
        insert into harvest_reports(device_id,prefecture,city,lat,lng,crop,year,season,result,nickname)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        on conflict(device_id,crop,year,season) do update set
          prefecture=excluded.prefecture, city=excluded.city, lat=excluded.lat, lng=excluded.lng,
          result=excluded.result, nickname=excluded.nickname, updated_at=now()
        returning *`, [row.device_id,row.prefecture,row.city,row.lat,row.lng,row.crop,row.year,row.season,row.result,row.nickname]);
      await client.query('commit');
      return rows[0];
    } catch (err) { await client.query('rollback'); throw err; } finally { client.release(); }
  }
  const i = memory.harvest.findIndex(r => r.device_id===row.device_id && r.crop===row.crop && r.year===row.year && r.season===row.season);
  const saved = { ...row, id: i >= 0 ? memory.harvest[i].id : Date.now(), updated_at: new Date().toISOString() };
  if (i >= 0) memory.harvest[i] = saved; else memory.harvest.push(saved);
  return saved;
}

async function replaceHarvest(input) {
  const device_id = clean(input.deviceId, 80);
  const year = num(input.year) || new Date().getFullYear();
  const season = input.season === 'autumn' ? 'autumn' : 'spring';
  const base = { prefecture: clean(input.prefecture, 40), city: clean(input.city, 60), lat: num(input.lat), lng: num(input.lng) };
  const nickname = clean(input.nickname, 10);
  const message = clean(input.message, 30);
  const entries = [];
  for (const [crop, result] of Object.entries(input.entries || {})) {
    if (['good','normal','bad'].includes(result)) entries.push({ crop: clean(crop, 40), result });
  }
  if (!device_id) throw new Error('missing device');
  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock(918273)');
      if (entries.length) { await ensurePinNumber(client, device_id); await client.query('update pin_numbers set message=$2 where device_id=$1', [device_id, message]); }
      if (entries.length) await client.query('delete from harvest_reports where device_id=$1 and year=$2 and season=$3', [device_id, year, season]);
      else await client.query('delete from harvest_reports where device_id=$1', [device_id]);
      for (const e of entries) {
        await client.query('insert into harvest_reports(device_id,prefecture,city,lat,lng,crop,year,season,result,nickname) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
          [device_id, base.prefecture, base.city, base.lat, base.lng, e.crop, year, season, e.result, nickname]);
      }
      if (!entries.length) {
        // Deleting every post frees the pin number for the next poster.
        await client.query(`delete from pin_numbers p where p.device_id=$1
          and not exists (select 1 from harvest_reports h where h.device_id = p.device_id)`, [device_id]);
      }
      await client.query('commit');
    } catch (err) { await client.query('rollback'); throw err; } finally { client.release(); }
    return { ok: true, count: entries.length };
  }
  memory.harvest = entries.length ? memory.harvest.filter(r => !(r.device_id===device_id && r.year===year && r.season===season)) : memory.harvest.filter(r => r.device_id!==device_id);
  for (const e of entries) memory.harvest.push({ device_id, ...base, crop: e.crop, year, season, result: e.result, nickname, id: Date.now()+Math.random(), updated_at: new Date().toISOString() });
  return { ok: true, count: entries.length };
}

async function createPlanting(input) {
  const row = {
    device_id: clean(input.deviceId, 80),
    prefecture: clean(input.prefecture, 40),
    city: clean(input.city, 60),
    lat: num(input.lat), lng: num(input.lng),
    crop: clean(input.crop, 40),
    planted_on: /^\d{4}-\d{2}-\d{2}$/.test(String(input.plantedOn || '')) ? String(input.plantedOn) : new Date().toISOString().slice(0, 10),
  };
  if (!row.crop) throw new Error('crop is required');
  if (pool) {
    const { rows } = await pool.query(`
      insert into planting_reports(device_id,prefecture,city,lat,lng,crop,planted_on)
      values($1,$2,$3,$4,$5,$6,$7) returning *`,
      [row.device_id,row.prefecture,row.city,row.lat,row.lng,row.crop,row.planted_on]);
    return rows[0];
  }
  const saved = { ...row, id: Date.now(), created_at: new Date().toISOString() };
  memory.plantings.push(saved);
  return saved;
}

async function createPost(input) {
  const row = {
    device_id: clean(input.deviceId, 80),
    nickname: clean(input.nickname, 10),
    prefecture: clean(input.prefecture, 40),
    city: clean(input.city, 60),
    lat: num(input.lat), lng: num(input.lng),
    body: clean(input.body, 500),
    animal: ['bear','boar','other'].includes(input.animal) ? input.animal : null,
    animal_name: input.animal === 'other' ? clean(input.animalName, 10) : null,
    photo_url: await uploadPhoto(input.photoDataUrl),
  };
  if (!row.body) throw new Error('body is required');
  if (pool) {
    const { rows } = await pool.query(`
      insert into board_posts(device_id,nickname,prefecture,city,lat,lng,body,animal,animal_name,photo_url)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
      [row.device_id,row.nickname,row.prefecture,row.city,row.lat,row.lng,row.body,row.animal,row.animal_name,row.photo_url]);
    return rows[0];
  }
  const saved = { ...row, id: Date.now(), created_at: new Date().toISOString() };
  memory.posts.push(saved);
  return saved;
}

async function createComment(postId, input) {
  const row = {
    post_id: postId,
    device_id: clean(input.deviceId, 80),
    nickname: clean(input.nickname, 10),
    prefecture: clean(input.prefecture, 40),
    city: clean(input.city, 60),
    body: clean(input.body, 500),
    photo_url: await uploadPhoto(input.photoDataUrl),
  };
  if (!row.body) throw new Error('body is required');
  if (pool) {
    const { rows } = await pool.query(`
      insert into board_comments(post_id,device_id,nickname,prefecture,city,body,photo_url)
      values($1,$2,$3,$4,$5,$6,$7) returning *`,
      [row.post_id,row.device_id,row.nickname,row.prefecture,row.city,row.body,row.photo_url]);
    return rows[0];
  }
  const saved = { ...row, id: Date.now()+Math.random(), created_at: new Date().toISOString() };
  memory.comments.push(saved);
  return saved;
}

const mime = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.png':'image/png', '.jpg':'image/jpeg', '.webp':'image/webp', '.svg':'image/svg+xml' };

async function recordVisit(input) {
  const deviceId = String(input.deviceId || '').slice(0, 80);
  const page = input.page === 'world' ? 'world' : input.page === 'sowing' ? 'sowing' : 'ja';
  // Two separate counters: top pages (ja/world share) and sowing pages
  // (all three languages send page='sowing', so one device counts once
  // per Asia/Tokyo day across languages; total = distinct device-days).
  const group = page === 'sowing' ? ['sowing'] : ['ja', 'world'];
  if (pool) {
    await pool.query(`insert into site_visits (device_id, page) select $1,$2 where not exists (select 1 from site_visits where device_id=$1 and page=any($3) and day=(now() at time zone 'Asia/Tokyo')::date) on conflict (device_id, page, day) do nothing`, [deviceId, page, group]);
    const { rows } = await pool.query(`select count(distinct device_id) filter (where day=(now() at time zone 'Asia/Tokyo')::date)::int as today, count(distinct (device_id, day))::int as total from site_visits where page=any($1)`, [group]);
    return rows[0];
  }
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tokyo' });
  if (!memory.visits.some(v => v.deviceId === deviceId && v.day === day && group.includes(v.page))) memory.visits.push({ deviceId, page, day });
  const scoped = memory.visits.filter(v => group.includes(v.page));
  return { today: new Set(scoped.filter(v => v.day === day).map(v => v.deviceId)).size, total: new Set(scoped.map(v => v.deviceId + '|' + v.day)).size };
}

// Climate cache: first visitor for an area waits, later visitors get it instantly.
const climateMemoryCache = new Map();
const climateInFlight = new Map();
async function getClimate(params) {
  const lat = num(params.get('lat')), lon = num(params.get('lon'));
  const tz = params.get('tz') || 'auto';
  if (lat === null || lon === null || lat < -90 || lat > 90 || lon < -180 || lon > 180) throw new Error('bad place');
  if (!['Asia/Tokyo', 'auto'].includes(tz)) throw new Error('bad timezone');
  const glat = Math.round(lat * 20) / 20, glon = Math.round(lon * 20) / 20;
  const key = glat.toFixed(2) + ',' + glon.toFixed(2) + ',' + tz;
  if (climateMemoryCache.has(key)) return climateMemoryCache.get(key);
  if (climateInFlight.has(key)) return climateInFlight.get(key);
  const job = (async () => {
    if (pool) {
      try {
        const r = await pool.query('select data from climate_cache where cache_key=$1', [key]);
        if (r.rows[0]) { climateMemoryCache.set(key, r.rows[0].data); return r.rows[0].data; }
      } catch (e) { console.error('climate cache read', e.message); }
    }
    const years = [2021, 2022, 2023, 2024, 2025];
    // One year at a time: a 5-request burst from the shared server address
    // can trip the weather source's limit even for a first-time visitor.
    const parts = [];
    for (const y of years) {
      const u = 'https://archive-api.open-meteo.com/v1/archive?latitude=' + glat + '&longitude=' + glon +
        '&start_date=' + y + '-01-01&end_date=' + y + '-12-31&daily=temperature_2m_mean,temperature_2m_max,temperature_2m_min,relative_humidity_2m_mean,wind_speed_10m_mean,precipitation_sum,sunshine_duration,soil_temperature_0_to_7cm_mean,soil_temperature_7_to_28cm_mean,soil_moisture_0_to_7cm_mean,shortwave_radiation_sum&timezone=' + encodeURIComponent(tz) + '&elevation=nan';
      let part = null;
      for (let attempt = 0; attempt < 2 && !part; attempt++) {
        if (attempt) await new Promise(r => setTimeout(r, 2000));
        const r = await fetch(u, { signal: AbortSignal.timeout(45000) });
        if (r.ok) part = await r.json();
        else if (attempt === 1 || (r.status !== 429 && r.status < 500)) { const e = new Error('climate http ' + r.status); e.status = r.status; throw e; }
      }
      parts.push(part);
    }
    const j = parts[0];
    if (!j.daily || !j.daily.time) throw new Error('climate no data');
    parts.slice(1).forEach(part => Object.keys(j.daily).forEach(k => { j.daily[k] = j.daily[k].concat(part.daily[k]); }));
    climateMemoryCache.set(key, j);
    if (climateMemoryCache.size > 200) climateMemoryCache.delete(climateMemoryCache.keys().next().value);
    if (pool) {
      try { await pool.query('insert into climate_cache(cache_key,data) values($1,$2) on conflict(cache_key) do update set data=excluded.data, created_at=now()', [key, JSON.stringify(j)]); }
      catch (e) { console.error('climate cache write', e.message); }
    }
    return j;
  })();
  climateInFlight.set(key, job);
  try { return await job; } finally { climateInFlight.delete(key); }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true });
    if (url.pathname === '/api/climate' && req.method === 'GET') return sendJson(res, 200, await getClimate(url.searchParams));
    if (url.pathname === '/api/state' && req.method === 'GET') return sendJson(res, 200, await getState(url.searchParams));
    if (url.pathname === '/api/visit' && req.method === 'POST') return sendJson(res, 200, await recordVisit(await readJson(req)));
    if (url.pathname === '/api/harvest' && req.method === 'POST') return sendJson(res, 201, await createHarvest(await readJson(req)));
    if (url.pathname === '/api/harvest/replace' && req.method === 'POST') return sendJson(res, 201, await replaceHarvest(await readJson(req)));
    if (url.pathname === '/api/planting' && req.method === 'POST') return sendJson(res, 201, await createPlanting(await readJson(req)));
    if (url.pathname === '/api/board' && req.method === 'POST') return sendJson(res, 201, await createPost(await readJson(req)));
    const commentMatch = /^\/api\/board\/(\d+)\/comments$/.exec(url.pathname);
    if (commentMatch && req.method === 'POST') return sendJson(res, 201, await createComment(Number(commentMatch[1]), await readJson(req)));
    if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });

    const requested = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const safe = normalize(requested).replace(/^(\.\.[/\\])+/, '');
    const file = join(root, safe);
    if (!file.startsWith(root)) return sendJson(res, 403, { error: 'forbidden' });
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': mime[extname(file)] || 'application/octet-stream', 'cache-control': extname(file)==='.html' ? 'no-cache' : 'public, max-age=300' });
    res.end(data);
  } catch (error) {
    console.error(error);
    sendJson(res, error.code === 'ENOENT' ? 404 : (error.status || 400), { error: error.message || 'error' });
  }
});

await initDb();
server.listen(port, () => console.log(`yasai app listening on ${port}`));
