-- Security review follow-ups (December 2026).
--
-- 1. A host claim in a meeting may only lapse, or an empty one be taken, while
--    the session holds nothing private. Once a lot has run, or the host has
--    saved a payment line, queued a lot or added a photo, nobody can take the
--    claim just by waiting: that would hand them the results, the payment line
--    winners are told to use, and the reserves. Zoom's own signed notices
--    (meeting started, role changed) still move or share control.
-- 2. Naming someone host or co-host removes their max bid.
-- 3. Winner pages know when they belong to a practice room.
-- 4. IP counters are cleared every five minutes, so none outlives the claim in
--    the privacy policy.

create or replace function public.session_has_private_data(p_uuid text)
returns boolean
language sql stable set search_path = public as $$
  select exists (select 1 from public.auction_sessions where uuid = p_uuid and round_no > 0)
      or exists (select 1 from public.auction_payment where session_uuid = p_uuid)
      or exists (select 1 from public.auction_queue where session_uuid = p_uuid)
      or exists (select 1 from public.auction_photos where session_uuid = p_uuid);
$$;
revoke execute on function public.session_has_private_data(text) from public, anon, authenticated;
grant execute on function public.session_has_private_data(text) to service_role;

create or replace function public.host_gate(p_uuid text, p_host_key text)
returns text
language plpgsql set search_path = public as $$
declare
  s public.auction_sessions%rowtype;
  v_stale boolean;
  v_private boolean;
begin
  if p_uuid like 'mtg-%' and p_host_key is null then
    return 'unverified';
  end if;
  insert into public.auction_sessions (uuid) values (p_uuid) on conflict (uuid) do nothing;
  select * into s from public.auction_sessions where uuid = p_uuid for update;

  v_stale := s.status <> 'open' and s.updated_at < now() - interval '2 hours';
  v_private := p_uuid like 'mtg-%' and public.session_has_private_data(p_uuid);
  if v_private then
    v_stale := false;
  end if;
  if (s.host_key is not null and s.host_key is distinct from p_host_key and not v_stale)
     or (s.host_key is null and v_private) then
    return 'not_host';
  end if;
  if p_uuid like 'mtg-%' and s.host_key is distinct from p_host_key then
    update public.auction_sessions
       set host_key = p_host_key, host_verified = false
     where uuid = p_uuid;
  end if;
  return null;
end;
$$;

create or replace function public.start_round(
  p_uuid text, p_host_key text, p_item text, p_opening integer,
  p_reserve integer, p_seconds integer, p_extend_window integer, p_extend_by integer,
  p_buy_now integer default null
) returns jsonb
language plpgsql set search_path = public as $$
declare
  s public.auction_sessions%rowtype;
  v_stale boolean;
  v_takeover boolean;
  v_private boolean;
begin
  if p_seconds < 5 or p_seconds > 3600 then
    return jsonb_build_object('ok', false, 'reason', 'bad_seconds');
  end if;
  -- Buy Now must be reachable by bidding (above the opening price) and can
  -- never sell below the reserve.
  if p_buy_now is not null and (
       p_buy_now <= p_opening or p_buy_now > 1000000
       or (p_reserve is not null and p_buy_now < p_reserve)) then
    return jsonb_build_object('ok', false, 'reason', 'bad_buy_now');
  end if;
  if p_uuid like 'mtg-%' and p_host_key is null then
    return jsonb_build_object('ok', false, 'reason', 'unverified');
  end if;

  insert into public.auction_sessions (uuid) values (p_uuid) on conflict (uuid) do nothing;
  select * into s from public.auction_sessions where uuid = p_uuid for update;

  v_stale := s.status <> 'open' and s.updated_at < now() - interval '2 hours';
  v_private := p_uuid like 'mtg-%' and public.session_has_private_data(p_uuid);
  if v_private then
    v_stale := false;
  end if;
  if (s.host_key is not null and s.host_key is distinct from p_host_key and not v_stale)
     or (s.host_key is null and v_private) then
    return jsonb_build_object('ok', false, 'reason', 'not_host');
  end if;
  if s.status = 'open' and s.ends_at > now() then
    return jsonb_build_object('ok', false, 'reason', 'round_open', 'session', to_jsonb(s));
  end if;

  v_takeover := p_uuid like 'mtg-%' and s.host_key is distinct from p_host_key;

  update public.auction_sessions
     set host_key = case when p_uuid like 'mtg-%' then p_host_key else null end,
         host_verified = case when v_takeover then false else s.host_verified end,
         round_no = s.round_no + 1,
         item_name = p_item,
         opening_bid = p_opening,
         current_bid = p_opening,
         last_bidder_id = null,
         last_bidder_name = null,
         reserve_price = p_reserve,
         buy_now_price = p_buy_now,
         bought_now = false,
         ends_at = now() + make_interval(secs => p_seconds),
         closed_at = null,
         extend_window_seconds = p_extend_window,
         extend_by_seconds = p_extend_by,
         status = 'open',
         updated_at = clock_timestamp()
   where uuid = p_uuid
   returning * into s;

  return jsonb_build_object('ok', true, 'session', to_jsonb(s));
end;
$$;

create or replace function public.set_cohost(p_uuid text, p_key text, p_on boolean, p_ts bigint default 0)
returns jsonb
language plpgsql set search_path = public as $$
declare
  v_applied integer;
begin
  if p_uuid not like 'mtg-%' or p_key is null or p_key = '' then
    return jsonb_build_object('ok', false, 'reason', 'bad_input');
  end if;
  insert into public.auction_sessions (uuid) values (p_uuid) on conflict (uuid) do nothing;
  if p_on and not exists (select 1 from public.auction_cohosts where session_uuid = p_uuid and bidder_key = p_key)
     and (select count(*) from public.auction_cohosts where session_uuid = p_uuid and is_cohost) >= 50 then
    return jsonb_build_object('ok', false, 'reason', 'too_many');
  end if;
  insert into public.auction_cohosts as c (session_uuid, bidder_key, is_cohost, event_ts)
  values (p_uuid, p_key, p_on, p_ts)
  on conflict (session_uuid, bidder_key) do update
    set is_cohost = excluded.is_cohost, event_ts = excluded.event_ts
    where excluded.event_ts >= c.event_ts;
  get diagnostics v_applied = row_count;
  -- Someone who now runs the auction must not keep a max bid bidding for them.
  if p_on and v_applied > 0 then
    delete from public.auction_max_bids where session_uuid = p_uuid and bidder_key = p_key;
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.set_meeting_host(p_uuid text, p_host_key text)
returns jsonb
language plpgsql set search_path = public as $$
declare
  s public.auction_sessions%rowtype;
begin
  if p_uuid not like 'mtg-%' or p_host_key is null or p_host_key = '' then
    return jsonb_build_object('ok', false, 'reason', 'bad_input');
  end if;
  insert into public.auction_sessions as t (uuid, host_key, host_verified)
  values (p_uuid, p_host_key, true)
  on conflict (uuid) do update set
    host_key = excluded.host_key,
    host_verified = true,
    updated_at = clock_timestamp()
  returning * into s;
  delete from public.auction_max_bids where session_uuid = p_uuid and bidder_key = p_host_key;
  return jsonb_build_object('ok', true, 'session', to_jsonb(s));
end;
$$;

create or replace function public.winner_page(p_token text)
returns jsonb
language plpgsql stable set search_path = public as $$
declare
  l public.auction_win_links%rowtype;
  s public.auction_sessions%rowtype;
  v_wins jsonb;
  v_note text;
  v_ttl interval;
begin
  select * into l from public.auction_win_links where token = p_token;
  if not found then
    return null;
  end if;
  select * into s from public.auction_sessions where uuid = l.session_uuid;
  select coalesce(jsonb_agg(jsonb_build_object(
           'round_no', round_no, 'item_name', item_name, 'final_bid', final_bid,
           'bought_now', bought_now, 'paid', paid_at is not null, 'closed_at', closed_at,
           'photo_id', photo_id)
           order by round_no), '[]'::jsonb)
    into v_wins
    from public.auction_rounds
   where session_uuid = l.session_uuid and winner_key = l.winner_key and outcome = 'sold';
  select note into v_note from public.auction_payment where session_uuid = l.session_uuid;
  v_ttl := case when l.session_uuid like 'mtg-%' then interval '30 days' else interval '24 hours' end;
  return jsonb_build_object('wins', v_wins, 'note', v_note, 'expires_at', s.updated_at + v_ttl,
                            'practice', l.session_uuid not like 'mtg-%');
end;
$$;

create or replace function public.purge_zoom_user(p_bidder_key text)
returns jsonb
language plpgsql set search_path = public as $$
declare
  v_max integer;
  v_bids integer;
  v_rounds integer;
  v_sessions integer;
begin
  if p_bidder_key is null or length(p_bidder_key) = 0 or p_bidder_key = 'removed' then
    return jsonb_build_object('ok', false, 'reason', 'bad_key');
  end if;

  delete from public.auction_payment
   where session_uuid in (select uuid from public.auction_sessions where host_key = p_bidder_key);
  delete from public.auction_queue
   where session_uuid in (select uuid from public.auction_sessions where host_key = p_bidder_key);
  update public.auction_sessions set queue_count = 0, queue_next = null
   where host_key = p_bidder_key;
  delete from public.auction_photos
   where session_uuid in (select uuid from public.auction_sessions where host_key = p_bidder_key);
  delete from public.auction_win_links where winner_key = p_bidder_key;
  delete from public.auction_cohosts where bidder_key = p_bidder_key;
  delete from public.auction_max_bids where bidder_key = p_bidder_key;
  get diagnostics v_max = row_count;

  update public.auction_bids
     set bidder_key = 'removed', bidder_name = 'Removed bidder', verified = false
   where bidder_key = p_bidder_key;
  get diagnostics v_bids = row_count;

  update public.auction_rounds
     set winner_key = 'removed', winner_name = 'Removed bidder', winner_verified = false
   where winner_key = p_bidder_key;
  get diagnostics v_rounds = row_count;

  update public.auction_sessions
     set host_key = case when host_key = p_bidder_key then null else host_key end,
         host_verified = case when host_key = p_bidder_key then false else host_verified end,
         last_bidder_id = case when last_bidder_id = p_bidder_key then 'removed' else last_bidder_id end,
         last_bidder_name = case when last_bidder_id = p_bidder_key then 'Removed bidder' else last_bidder_name end
   where host_key = p_bidder_key or last_bidder_id = p_bidder_key;
  get diagnostics v_sessions = row_count;

  return jsonb_build_object('ok', true, 'max_bids', v_max, 'bids', v_bids, 'rounds', v_rounds, 'sessions', v_sessions);
end;
$$;

create or replace function public.clear_rate_limits()
returns void
language sql set search_path = public as $$
  delete from public.rate_limits where window_start < now() - interval '1 hour';
$$;
revoke execute on function public.clear_rate_limits() from public, anon, authenticated;
grant execute on function public.clear_rate_limits() to service_role;
select cron.schedule('gavel-clear-rate-limits', '*/5 * * * *', 'select public.clear_rate_limits()');

-- take_next_photo only runs as a trigger; nothing needs to call it.
revoke execute on function public.take_next_photo() from public, anon, authenticated;

notify pgrst, 'reload schema';
