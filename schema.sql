-- The Node server creates these tables automatically on first start.
-- This file is a readable copy for backup/manual setup in Supabase SQL Editor.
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
