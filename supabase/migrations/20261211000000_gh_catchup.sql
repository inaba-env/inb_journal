-- /github：GitHub の Issue・PR・ウォッチ中のブランチのコミットを貯め、画面はここだけを読む。
-- 取り込みは pg_cron が 2 分おきに pg_net で Web の /api/github/sync を呼んで行い、書き込みは下の gh_* 関数を通す。
-- 画面を開いたときは GitHub に問い合わせない（gh_state を 1 回呼ぶだけ）。
--
-- 権限：どのテーブルも RLS を有効にし、anon / authenticated には何も与えない。service_role は SELECT と gh_* 関数の EXECUTE だけ。
-- sync_id：その行を最後に書いた取り込み（gh_sync_log.id）。画面はこれより新しい行だけを読み直して足す（gh_changes）

create extension if not exists pg_net with schema extensions;

-- ---------- テーブル ----------

create table public.gh_repos (
  name text primary key,                      -- owner/name
  synced_at timestamptz,                      -- 前回の差分取り込みで「ここまで取った」時刻
  oldest_loaded timestamptz,                  -- これより古い分はまだ取っていない（「さらに読み込む」で 14 日ずつさかのぼる）
  added_at timestamptz not null default now()
);
comment on table public.gh_repos is '/github の対象のリポジトリ';

create table public.gh_items (
  id text primary key,                        -- GraphQL の node id
  repo text not null,
  number integer not null,
  kind text not null check (kind in ('issue', 'pr')),
  title text not null,
  state text not null,                        -- OPEN | CLOSED | MERGED
  is_draft boolean not null default false,
  author text,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  closed_at timestamptz,
  merged_at timestamptz,
  head_ref text,
  base_ref text,
  labels text[] not null default '{}',
  ci_state text,                              -- SUCCESS | FAILURE | ERROR | PENDING | EXPECTED | null
  claude text,                                -- 🤖 と判定した理由（null なら人）
  commit_count integer,
  body text,                                  -- 本文。一覧には載せず、行を開いたときだけ返す
  body_at timestamptz,
  sync_id bigint not null default 0
);
create index gh_items_repo_number on public.gh_items (repo, number);
create index gh_items_sync_id on public.gh_items (sync_id);
comment on table public.gh_items is '/github の Issue・PR（取り込みで受け取った本文も持つ）';

create table public.gh_watches (
  id bigint generated always as identity primary key,
  repo text not null,
  branch text not null,
  added_at timestamptz not null default now(),
  synced_at timestamptz,
  removed_at timestamptz,
  removed_reason text,
  unique (repo, branch)
);
comment on table public.gh_watches is '/github でコミットを追うブランチ。マージ済み・削除済みになったら取り込みが自動で外す';

create table public.gh_commits (
  repo text not null,
  branch text not null,
  oid text not null,
  headline text not null,
  committed_at timestamptz not null,
  author text,
  ci_state text,
  claude text,
  sync_id bigint not null default 0,
  primary key (repo, branch, oid)
);
create index gh_commits_sync_id on public.gh_commits (sync_id);
comment on table public.gh_commits is '/github のウォッチ中のブランチのコミット';

create table public.gh_settings (
  id integer primary key default 1 check (id = 1),
  last_seen timestamptz,                      -- 「ここまで見た」を押した時刻。これより後の動きが未読
  stale_days integer not null default 3,      -- 「N 日動きなし」の N（PR だけ）
  repo_prefixes text[] not null default '{tsh_runner_,tsh_,nakadai_}',
  repo_aliases jsonb not null default '{}',   -- リポジトリごとの表示名
  repo_groups jsonb not null default '{}',    -- リポジトリごとのまとまり（色）。値は repo_prefixes のどれか
  tree_order text[] not null default '{main,release/*,develop}', -- ブランチの木の幹（左が親）。* は前方一致
  rate_remaining integer,                     -- レート制限の残り（トークンごとの残りの小さいほう）
  rate_reset timestamptz,
  next_sync_at timestamptz,                   -- 自動の取り込みはこの時刻まで飛ばす（レート制限が減ったら間隔を延ばす）
  running_kind text,                          -- 取り込み中の種類（auto | manual | older）。null なら止まっている
  running_since timestamptz,
  running_sync_id bigint
);
comment on table public.gh_settings is '/github の設定と取り込みの状態（1 行だけ）';

create table public.gh_sync_log (
  id bigint generated always as identity primary key,
  kind text not null,                         -- auto | manual | older
  started_at timestamptz not null default now(),
  ms integer,
  requests integer,
  items integer,
  commits integer,
  rate_remaining integer,
  rate_cost integer,
  error text,                                 -- 取り込みが失敗したとき（何も書かない）
  warning text                                -- 一部だけ取れなかったとき（トークンの権限が足りないなど）。取れた分は書く
);
comment on table public.gh_sync_log is '/github の取り込みの記録（かかった時間・リクエスト数・件数・レート制限の残り）';

create table public.gh_repo_trees (
  repo text primary key,
  data jsonb,                                 -- ブランチ・開いている PR・直近 14 日にマージされた PR
  fetched_at timestamptz,
  refreshing_since timestamptz,               -- 取り直し中（null なら止まっている）
  ms integer,
  requests integer,
  error text
);
comment on table public.gh_repo_trees is '/github のブランチの木（右のペイン）。保存分をすぐ出し、古ければ裏で取り直す';

create table public.gh_branch_compare (
  repo text not null,
  branch text not null,
  head_oid text not null,                     -- 比べたときのブランチの先頭
  base_oid text not null,                     -- 比べたときの既定のブランチの先頭
  ahead integer not null,
  behind integer not null,
  primary key (repo, branch)
);
comment on table public.gh_branch_compare is '/github のブランチが既定のブランチより何コミット進み・遅れているか。先頭が動いたものだけ取り直す';

do $$
declare
  t text;
begin
  foreach t in array array['gh_repos', 'gh_items', 'gh_watches', 'gh_commits', 'gh_settings', 'gh_sync_log', 'gh_repo_trees', 'gh_branch_compare'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated, service_role', t);
    execute format('grant select on public.%I to service_role', t);
  end loop;
end;
$$;

-- ---------- 初期値（gh-catchup と同じ） ----------

insert into public.gh_settings (id, last_seen, repo_aliases, repo_groups)
values (
  1,
  now() - interval '1 day',  -- 初めて開いたときは、直近 1 日分を未読として見せる
  '{"inaba-env/nakadai_demo": "nk-demo"}',
  '{"e-value-inc/tsh_runner_template": "tsh_", "e-value-inc/tsh_runner_demo": "tsh_"}'
);

insert into public.gh_repos (name) values
  ('e-value-inc/tsh_core'),
  ('e-value-inc/tsh_sdk'),
  ('e-value-inc/tsh_worker'),
  ('e-value-inc/tsh_docs'),
  ('e-value-inc/tsh_runner_template'),
  ('e-value-inc/tsh_runner_demo'),
  ('e-value-inc/tsh_runner_e_value'),
  ('e-value-inc/tsh_runner_mizuno'),
  ('e-value-inc/tsh_runner_suzuki_shokai'),
  ('e-value-inc/tsh_runner_taiyo_yuka'),
  ('inaba-env/nakadai'),
  ('inaba-env/nakadai_demo');

-- ---------- 画面が読む関数（読むだけ） ----------

-- 設定・取り込みの状態・ウォッチ・リポジトリ（小さいので毎回まるごと返す）
create function public.gh_meta()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'repos', (select coalesce(jsonb_agg(jsonb_build_object('name', r.name, 'synced_at', r.synced_at, 'oldest_loaded', r.oldest_loaded) order by r.name), '[]')
              from public.gh_repos r),
    'watches', (select coalesce(jsonb_agg(to_jsonb(w) - 'removed_at' - 'removed_reason' order by w.repo, w.branch), '[]')
                from public.gh_watches w where w.removed_at is null),
    'removed_watches', (select coalesce(jsonb_agg(to_jsonb(w) order by w.removed_at desc), '[]')
                        from (select * from public.gh_watches where removed_at is not null order by removed_at desc limit 10) w),
    'settings', (select to_jsonb(s) - 'id' - 'running_sync_id' from public.gh_settings s),
    'last_sync', (select to_jsonb(l) from public.gh_sync_log l where l.ms is not null order by l.id desc limit 1),
    'now', now()
  );
$$;

-- 画面に送る Issue・PR とコミット。件数が多い（合わせて 1,500 件ほど）ので軽く・速くする：
-- - 本文は外す（行を開いたときだけ gh_item_body で読む）。URL は repo と番号・oid から画面で組み立てる
-- - キー名を繰り返さないよう配列で送り、リポジトリ（コミットはリポジトリとブランチ）ごとにまとめる
-- - 時刻は UNIX 秒で送る（to_char で文字にするより DB 側が 10 倍ほど速く、短い）
-- 配列の並びは src/app/github/catchup.tsx の toItem・toCommit と合わせる。
-- p_after が null なら画面を開いたとき（開いているものと、読み込んだ範囲に入るもの）、数なら p_after より後の取り込みで書いた行だけ
create function public.gh_rows(p_after bigint)
returns json
language sql
stable
security definer
set search_path = ''
as $$
  with range as (
    select coalesce(min(oldest_loaded), now() - interval '14 days') as oldest from public.gh_repos
  ),
  items as (
    select i.* from public.gh_items i, range
    where i.repo in (select name from public.gh_repos)
      and case when p_after is null
        then i.state = 'OPEN' or i.created_at >= range.oldest or i.merged_at >= range.oldest or i.closed_at >= range.oldest
        else i.sync_id > p_after end
  ),
  commits as (
    select c.* from public.gh_commits c
    join public.gh_watches w on w.repo = c.repo and w.branch = c.branch and w.removed_at is null, range
    where case when p_after is null then c.committed_at >= range.oldest else c.sync_id > p_after end
  )
  select json_build_object(
    'items', (select coalesce(json_agg(json_build_array(g.repo, g.rows)), '[]') from (
      select i.repo, json_agg(json_build_array(
        i.id, i.number, i.kind, i.title, i.state, i.is_draft, i.author,
        extract(epoch from i.created_at)::bigint, extract(epoch from i.updated_at)::bigint,
        extract(epoch from i.closed_at)::bigint, extract(epoch from i.merged_at)::bigint,
        i.head_ref, i.base_ref, i.labels, i.ci_state, i.claude, i.commit_count)) as rows
      from items i group by i.repo) g),
    'commits', (select coalesce(json_agg(json_build_array(g.repo, g.branch, g.rows)), '[]') from (
      select c.repo, c.branch, json_agg(json_build_array(
        c.oid, c.headline, extract(epoch from c.committed_at)::bigint, c.ci_state, c.claude)) as rows
      from commits c group by c.repo, c.branch) g),
    'cursor', (select coalesce(max(id), 0) from public.gh_sync_log where ms is not null),
    'meta', public.gh_meta()
  );
$$;

-- 画面を開いたときに 1 回だけ呼ぶ
create function public.gh_state()
returns json
language sql
stable
security definer
set search_path = ''
as $$
  select public.gh_rows(null);
$$;

-- 画面からの読み直し。p_after より後の取り込みで書いた行だけと、設定・取り込みの状態を返す
create function public.gh_changes(p_after bigint)
returns json
language sql
stable
security definer
set search_path = ''
as $$
  select public.gh_rows(coalesce(p_after, 0));
$$;

create function public.gh_item_body(p_id text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select body from public.gh_items where id = p_id;
$$;

-- ---------- 取り込みを起動する（pg_net で Web の /api/github/sync を呼ぶ。呼んだらすぐ戻る） ----------
-- 呼び先と合言葉は Vault に置く（gh_sync_url / gh_sync_secret）。手順は supabase/snippets/gh_sync_setup.sql
create function public.gh_kick(p_body jsonb)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'gh_sync_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'gh_sync_secret';
  if v_url is null or v_secret is null then
    raise exception 'Vault に gh_sync_url / gh_sync_secret がありません';
  end if;
  return net.http_post(
    url := v_url,
    body := p_body,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-gh-sync-secret', v_secret),
    timeout_milliseconds := 5000
  );
end;
$$;

-- 画面の「更新」「さらに読み込む」と、pg_cron の 2 分おきの起動。取り込み中なら起動しない
create function public.gh_request_sync(p_kind text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.gh_settings;
begin
  if p_kind not in ('auto', 'manual', 'older') then raise exception 'bad kind %', p_kind; end if;
  select * into s from public.gh_settings where id = 1;
  if s.running_kind is not null and s.running_since > now() - interval '5 minutes' then return false; end if;
  if p_kind = 'auto' and s.next_sync_at > now() then return false; end if;
  perform public.gh_kick(jsonb_build_object('kind', p_kind));
  return true;
end;
$$;

-- ブランチの木：保存分を返し、1 分以上前のもの（または p_force）は裏で取り直す
create function public.gh_request_tree(p_repo text, p_force boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  t public.gh_repo_trees;
  v_refreshing boolean;
begin
  if not exists (select 1 from public.gh_repos where name = p_repo) then raise exception 'unknown repo %', p_repo; end if;
  insert into public.gh_repo_trees (repo) values (p_repo) on conflict do nothing;
  select * into t from public.gh_repo_trees where repo = p_repo for update;
  v_refreshing := t.refreshing_since is not null and t.refreshing_since > now() - interval '2 minutes';
  if not v_refreshing and (p_force or t.fetched_at is null or t.fetched_at < now() - interval '1 minute') then
    update public.gh_repo_trees set refreshing_since = now(), error = null where repo = p_repo;
    perform public.gh_kick(jsonb_build_object('kind', 'tree', 'repo', p_repo));
    v_refreshing := true;
  end if;
  return jsonb_build_object(
    'repo', p_repo, 'data', t.data, 'fetched_at', t.fetched_at, 'refreshing', v_refreshing,
    'ms', t.ms, 'requests', t.requests, 'error', t.error,
    'compare', (select coalesce(jsonb_object_agg(c.branch, jsonb_build_object('ahead', c.ahead, 'behind', c.behind)), '{}')
                from public.gh_branch_compare c where c.repo = p_repo)
  );
end;
$$;

-- ---------- 取り込み（/api/github/sync）が呼ぶ関数 ----------

-- 取り込みを始める。取り込み中・自動の間隔待ちなら null。始められたら、取り込みに要る今の状態を返す
create function public.gh_begin_sync(p_kind text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.gh_settings;
  v_id bigint;
begin
  select * into s from public.gh_settings where id = 1 for update;
  if s.running_kind is not null and s.running_since > now() - interval '5 minutes' then return null; end if;
  if p_kind = 'auto' and s.next_sync_at > now() then return null; end if;
  insert into public.gh_sync_log (kind) values (p_kind) returning id into v_id;
  update public.gh_settings set running_kind = p_kind, running_since = now(), running_sync_id = v_id where id = 1;
  return jsonb_build_object(
    'sync_id', v_id,
    'started_at', now(),
    'repos', (select coalesce(jsonb_agg(to_jsonb(r)), '[]') from public.gh_repos r),
    'watches', (select coalesce(jsonb_agg(jsonb_build_object(
                  'id', w.id, 'repo', w.repo, 'branch', w.branch, 'synced_at', w.synced_at,
                  -- CI がまだ終わっていないコミットがあれば、その時刻から取り直して結果を拾う
                  'pending_since', (select min(c.committed_at) from public.gh_commits c
                                    where c.repo = w.repo and c.branch = w.branch and c.ci_state in ('PENDING', 'EXPECTED')
                                      and c.committed_at > now() - interval '1 day'))), '[]')
                from public.gh_watches w where w.removed_at is null),
    -- コミット数を取っていない PR（取り込み直後に一度だけ埋める）
    'missing_commit_count', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'repo', m.repo)), '[]')
                             from (select id, repo from public.gh_items where kind = 'pr' and commit_count is null limit 500) m)
  );
end;
$$;

-- 取り込みの結果を 1 回で書く。p は /api/github/sync が組み立てる（items・light・backfill・commits・watches・repos・ログ）
create function public.gh_finish_sync(p_sync_id bigint, p jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text := p->>'kind';
  v_started timestamptz := (p->>'started_at')::timestamptz;
  v_error text := p->>'error';
begin
  if v_error is null then
    insert into public.gh_items as t (id, repo, number, kind, title, state, is_draft, author, created_at, updated_at,
      closed_at, merged_at, head_ref, base_ref, labels, ci_state, claude, commit_count, body, body_at, sync_id)
    select r.id, r.repo, r.number, r.kind, r.title, r.state, r.is_draft, r.author, r.created_at, r.updated_at,
      r.closed_at, r.merged_at, r.head_ref, r.base_ref, coalesce(r.labels, '{}'), r.ci_state, r.claude, r.commit_count,
      r.body, case when r.body is null then null else r.updated_at end, p_sync_id
    from jsonb_to_recordset(coalesce(p->'items', '[]')) as r(id text, repo text, number integer, kind text, title text, state text,
      is_draft boolean, author text, created_at timestamptz, updated_at timestamptz, closed_at timestamptz, merged_at timestamptz,
      head_ref text, base_ref text, labels text[], ci_state text, claude text, commit_count integer, body text)
    on conflict (id) do update set title = excluded.title, state = excluded.state, is_draft = excluded.is_draft,
      updated_at = excluded.updated_at, closed_at = excluded.closed_at, merged_at = excluded.merged_at,
      head_ref = excluded.head_ref, base_ref = excluded.base_ref, labels = excluded.labels, ci_state = excluded.ci_state,
      claude = excluded.claude, commit_count = coalesce(excluded.commit_count, t.commit_count),
      body = coalesce(excluded.body, t.body), body_at = case when excluded.body is null then t.body_at else excluded.body_at end,
      sync_id = p_sync_id;

    -- 開いている PR の CI・draft（変わったものだけ）
    update public.gh_items i set is_draft = l.is_draft, ci_state = l.ci_state, sync_id = p_sync_id
    from jsonb_to_recordset(coalesce(p->'light', '[]')) as l(id text, is_draft boolean, ci_state text)
    where i.id = l.id and (i.is_draft is distinct from l.is_draft or i.ci_state is distinct from l.ci_state);

    update public.gh_items i set commit_count = b.commit_count, sync_id = p_sync_id
    from jsonb_to_recordset(coalesce(p->'backfill', '[]')) as b(id text, commit_count integer)
    where i.id = b.id;

    insert into public.gh_commits as t (repo, branch, oid, headline, committed_at, author, ci_state, claude, sync_id)
    select c.repo, c.branch, c.oid, c.headline, c.committed_at, c.author, c.ci_state, c.claude, p_sync_id
    from jsonb_to_recordset(coalesce(p->'commits', '[]')) as c(repo text, branch text, oid text, headline text,
      committed_at timestamptz, author text, ci_state text, claude text)
    on conflict (repo, branch, oid) do update set ci_state = excluded.ci_state, sync_id = p_sync_id;

    -- スカッシュマージのコミット「... (#123)」は、元の PR が 🤖 ならそれに従う
    update public.gh_commits c set claude = 'PR #' || m.n
    from (
      select c2.repo, c2.branch, c2.oid,
        coalesce(substring(c2.headline from '\(#(\d+)\)\s*$'), substring(c2.headline from '^Merge pull request #(\d+)')) as n
      from public.gh_commits c2 where c2.sync_id = p_sync_id and c2.claude is null
    ) m
    where c.repo = m.repo and c.branch = m.branch and c.oid = m.oid and m.n is not null
      and exists (select 1 from public.gh_items i where i.repo = c.repo and i.number = m.n::integer and i.claude is not null);

    if v_kind = 'older' then
      update public.gh_repos set oldest_loaded = oldest_loaded - interval '14 days' where oldest_loaded is not null;
    else
      update public.gh_repos set synced_at = v_started, oldest_loaded = coalesce(oldest_loaded, v_started - interval '14 days') where true;
      -- マージ済み・削除済みのブランチはウォッチから外す（理由は取り込みの側で決める）
      update public.gh_watches w set
        removed_at = case when x.reason is null then null else v_started end,
        removed_reason = x.reason,
        synced_at = case when x.reason is null then v_started else w.synced_at end
      from jsonb_to_recordset(coalesce(p->'watches', '[]')) as x(id bigint, reason text)
      where w.id = x.id and w.removed_at is null;
    end if;
  end if;

  update public.gh_sync_log set ms = (p->>'ms')::integer, requests = (p->>'requests')::integer,
    items = jsonb_array_length(coalesce(p->'items', '[]')), commits = jsonb_array_length(coalesce(p->'commits', '[]')),
    rate_remaining = (p->>'rate_remaining')::integer, rate_cost = (p->>'rate_cost')::integer, error = v_error, warning = p->>'warning'
  where id = p_sync_id;

  update public.gh_settings set
    running_kind = null, running_since = null, running_sync_id = null,
    rate_remaining = coalesce((p->>'rate_remaining')::integer, rate_remaining),
    rate_reset = coalesce((p->>'rate_reset')::timestamptz, rate_reset),
    next_sync_at = coalesce((p->>'next_sync_at')::timestamptz, next_sync_at)
  where id = 1;
end;
$$;

-- ブランチの木：ブランチ・PR を保存する（↑↓ は続けて gh_save_compare で）
create function public.gh_save_tree(p_repo text, p_data jsonb)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  update public.gh_repo_trees set data = p_data, fetched_at = now() where repo = p_repo;
  select coalesce(jsonb_object_agg(c.branch, jsonb_build_object('head_oid', c.head_oid, 'base_oid', c.base_oid)), '{}')
  from public.gh_branch_compare c where c.repo = p_repo;
$$;

-- ↑↓ を保存して取り直しを終える。p_rows は [{branch, head_oid, base_oid, ahead, behind}]
create function public.gh_save_compare(p_repo text, p_rows jsonb, p_ms integer, p_requests integer, p_error text)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.gh_branch_compare as t (repo, branch, head_oid, base_oid, ahead, behind)
  select p_repo, r.branch, r.head_oid, r.base_oid, r.ahead, r.behind
  from jsonb_to_recordset(coalesce(p_rows, '[]')) as r(branch text, head_oid text, base_oid text, ahead integer, behind integer)
  on conflict (repo, branch) do update set head_oid = excluded.head_oid, base_oid = excluded.base_oid,
    ahead = excluded.ahead, behind = excluded.behind;
  update public.gh_repo_trees set refreshing_since = null, ms = p_ms, requests = p_requests, error = p_error where repo = p_repo;
$$;

-- ---------- 画面からの書き込み（本人だけ。Server Action で本人か確かめてから呼ぶ） ----------

create function public.gh_mark_seen()
returns timestamptz
language sql
security definer
set search_path = ''
as $$
  update public.gh_settings set last_seen = now() where id = 1 returning last_seen;
$$;

-- 設定の保存。渡したキーだけ変える
create function public.gh_save_settings(p jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.gh_settings set
    stale_days = coalesce((p->>'stale_days')::integer, stale_days),
    repo_prefixes = coalesce((select array_agg(x) from jsonb_array_elements_text(p->'repo_prefixes') x), case when p ? 'repo_prefixes' then '{}' else repo_prefixes end),
    repo_aliases = coalesce(p->'repo_aliases', repo_aliases),
    repo_groups = coalesce(p->'repo_groups', repo_groups),
    tree_order = coalesce((select array_agg(x) from jsonb_array_elements_text(p->'tree_order') x), case when p ? 'tree_order' then '{}' else tree_order end)
  where id = 1;
$$;

create function public.gh_add_watch(p_repo text, p_branch text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.gh_repos where name = p_repo) then raise exception 'unknown repo %', p_repo; end if;
  insert into public.gh_watches (repo, branch) values (p_repo, p_branch)
  on conflict (repo, branch) do update set removed_at = null, removed_reason = null, synced_at = null;
end;
$$;

create function public.gh_remove_watch(p_id bigint)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.gh_watches set removed_at = now(), removed_reason = '手で外した' where id = p_id and removed_at is null;
$$;

create function public.gh_add_repo(p_name text)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.gh_repos (name) values (p_name) on conflict do nothing;
$$;

create function public.gh_remove_repo(p_name text)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.gh_repos where name = p_name;
  update public.gh_watches set removed_at = now(), removed_reason = 'リポジトリを外した' where repo = p_name and removed_at is null;
$$;

-- ---------- 関数の権限：service_role だけが呼べる ----------
do $$
declare
  f text;
begin
  foreach f in array array[
    'gh_meta()', 'gh_rows(bigint)', 'gh_state()', 'gh_changes(bigint)',
    'gh_item_body(text)', 'gh_kick(jsonb)', 'gh_request_sync(text)', 'gh_request_tree(text, boolean)',
    'gh_begin_sync(text)', 'gh_finish_sync(bigint, jsonb)', 'gh_save_tree(text, jsonb)',
    'gh_save_compare(text, jsonb, integer, integer, text)', 'gh_mark_seen()', 'gh_save_settings(jsonb)',
    'gh_add_watch(text, text)', 'gh_remove_watch(bigint)', 'gh_add_repo(text)', 'gh_remove_repo(text)'
  ] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
-- 画面からは pg_net を直接呼ばせない（gh_kick は security definer で呼ぶ）
revoke execute on function public.gh_kick(jsonb) from service_role;
