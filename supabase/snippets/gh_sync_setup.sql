-- /github の取り込みを 2 分おきに動かす設定（マイグレーションとは別に、環境ごとに 1 回だけ流す）。
-- <URL> と <SECRET> を置き換えて SQL Editor か psql で流す。
--   <URL>    本番：https://<Vercel のドメイン>/api/github/sync
--            ローカル：http://host.docker.internal:3000/api/github/sync（next dev / next start の番号に合わせる）
--   <SECRET> Vercel（または .env.local）の GH_SYNC_SECRET と同じ値（openssl rand -hex 32 などで作る）
-- 流し直すときは、先に vault.secrets の同じ name の行を vault.update_secret で更新する

select vault.create_secret('<URL>', 'gh_sync_url', '/github の取り込みの入口');
select vault.create_secret('<SECRET>', 'gh_sync_secret', '/api/github/sync の合言葉');

create extension if not exists pg_cron;

-- 2 分おき。レート制限の残りが少ないときは gh_request_sync が飛ばす（gh_settings.next_sync_at）
select cron.schedule('gh-sync', '*/2 * * * *', $$select public.gh_request_sync('auto')$$);

-- pg_net の応答の記録は 6 時間で消える（既定）。gh-sync の実行記録は 2 分おきに溜まるので、1 日 1 回 7 日より前を消す（ほかのジョブの記録には触れない）
select cron.schedule('gh-sync-cleanup', '17 3 * * *', $$delete from cron.job_run_details where jobid in (select jobid from cron.job where jobname = 'gh-sync') and end_time < now() - interval '7 days'$$);
