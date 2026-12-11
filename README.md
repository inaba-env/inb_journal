# inb_journal — 凡事徹底の記録を見るページ

学び・睡眠・習慣・数値の記録を Supabase に貯め、それを見るためだけの Web ページ。
書き込みは Claude Code から Supabase MCP で行い、Web 側には登録画面を持たない。

ログを集めて入れる側も含めた仕組み全体は [docs/architecture.md](docs/architecture.md) にまとめている。

```
Claude Code ──(Supabase MCP)──▶ Supabase ──(秘密鍵でサーバー側から読む)──▶ Next.js ──▶ 閲覧者
```

## 誰が見られるか

| 閲覧者 | 条件 | 見えるもの |
|---|---|---|
| システムチーム | `ALLOWED_IPS` に入っている IP から来た | `is_private = false` の記録だけ |
| 本人 | `OWNER_EMAIL` でログインしている（どこからでも） | すべて（非公開の記録には「非公開」と付く） |
| それ以外 | — | `/login` に飛ばされる |

`/github`（GitHub の Issue・PR・ブランチの動きのタイムライン）は本人だけが開ける。チームの IP から来ても `/login` に飛ばす。判定は `src/proxy.ts` の `OWNER_ONLY_PATHS` と、ページ側の `resolveViewer` の `kind === "owner"`。ナビのリンクも本人にだけ出す。

- 判定は `src/proxy.ts`（入口）と `src/lib/access.ts` の `resolveViewer`（ページ側）の2か所で行う。proxy だけに頼らない
- 本人確認は Supabase Auth のメールアドレス＋パスワード。メールのリンク方式は、標準のメール送信が1時間に2通ほどしか送れず、開く端末が違うと失敗するのでやめた
- パスワードは `scripts/set-owner-password.sh` で付ける（`.env.local` の接続先に対して実行される）
- IP は `x-real-ip` / `x-forwarded-for` から取る。Vercel はこれを自分で上書きするので信用できるが、ほかの環境に置くときは前段のプロキシがヘッダーを上書きするか確認すること

## データ

テーブルは `supabase/migrations/` を参照。何をどのテーブルに入れるかは `docs/recording-rules.md` にまとめている。

| テーブル | 中身 |
|---|---|
| `notes` | その日に書き留めたこと（学び・振り返り・感謝・音楽）。大分類 `note_categories`・小分類 `note_kinds` で分け、画面はこの分け方どおりにセクション・小見出し・カードで出す |
| `links` | その日に参照したリンク・残しておきたいリンク。画面では「振り返り」の下に出す |
| `apple_music_links` | Apple Music のリンク（`links` とは別）。画面では「今日の音楽」の下に埋め込みプレーヤーで出す |
| `sleep_logs` | 睡眠。`day` は起きた日。`duration_min` は自動計算 |
| `calendar_events` | Google カレンダーの予定（メインのカレンダー。終日予定と欠席した予定は除く）。すべて非公開で、本人にだけタイムラインの「予定」の段に出す |
| `habits` / `habit_checks` | 凡事徹底のチェックリストの項目（`in_checklist`）と、日ごとのチェック |
| `metrics` / `metric_logs` | 体重・歩数など、項目を自由に増やせる数値記録 |
| `gh_*` | `/github` の Issue・PR・ウォッチ中のブランチのコミット・ブランチの木・設定。下の「GitHub（`/github`）」を参照 |
| `catchup_reports` / `catchup_items` / `catchup_scope` | 技術情報のキャッチアップ（週次レポートと緊急の脆弱性）。日の記録ではないので `days` にはぶら下げない。画面は `/catchup`。仕組みは [docs/architecture.md](docs/architecture.md#d-技術情報のキャッチアップcatchuppy) |

- 各テーブルとも RLS を有効にし、`anon` / `authenticated` には権限を与えていない（Data API から直接は読めない）
- Web が使う `service_role` には `SELECT` だけを与えている。書き込みは `~/.secretary/bin/journal-sync.py` が呼ぶ置き換え関数（`replace_work_sessions` / `replace_github_activities` / `replace_calendar_events`）と、`catchup.py` が呼ぶ `save_catchup_report`、`save_catchup_scope`、画面の反応（関心あり／知っておくべき／範囲外）が呼ぶ `set_catchup_feedback` を通してだけ行える。`/github` の書き込みは `gh_*` 関数だけを通す
- 公開・非公開は各テーブルの `is_private` で決める（`notes` / `sleep_logs` / `habits` / `metrics` など）。件数は非公開の分も含めて出す。`habit_checks` と `metric_logs` は親に従う

### GitHub（`/github`）

e-value-inc と inaba-env の決めたリポジトリ（初期値は tsh_* の 10 件と nakadai・nakadai_demo）の Issue・PR・ウォッチ中のブランチのコミットを、日付で区切ったタイムラインで出す。`~/dev/gh-catchup`（手元で動かしていた試作）を移したもの。

**表示を軽くするための決まり**

- ページを開いたときは GitHub に問い合わせない。Supabase に貯めた分を `gh_state` で 1 回読むだけ。送る行は開いているものと読み込んだ範囲に入るものだけ、列は一覧に要るものだけ（本文は外す。キー名を繰り返さない配列、時刻は UNIX 秒）
- 新しい分は裏で取り込む。pg_cron が 2 分おきに `gh_request_sync('auto')` を呼び、pg_net が `/api/github/sync` を叩く。取り込みは差分だけ（リポジトリ・ウォッチごとに前回の時刻を持つ）で、ふだんは owner ごとに GraphQL 1 リクエスト（トークンが owner ごとに別なので計 2、並べて走らせる）。GraphQL の検索（search）は fine-grained PAT だと private リポジトリが 1 件も返らないので使わず、リポジトリごとの Issue・PR の一覧を更新の新しい順に読み、前回の時刻より古いものが出たら止める（全リポジトリをエイリアスで 1 リクエストにまとめる）
- 画面は 30 秒おき（「更新」などを押したあとは 2 秒おき）に `gh_changes` で前回より後に書かれた行だけを読み直して足す。タブが裏にある間は読まない。Realtime にしなかったのは、ブラウザに Supabase のテーブルを読ませる権限（`authenticated` への SELECT と RLS のポリシー）が要り、「Web の Data API から直接は読めない」決まりを崩すため。取り込みは 2 分おきなので、30 秒の遅れは困らない
- 初回は直近 14 日分と開いているもの。「さかのぼる」で 14 日ずつ取る
- ブランチの木（タグを押すと右に出るペイン）は保存分をすぐ出し、1 分より古ければ裏で取り直す。↑↓（既定のブランチより進み・遅れ）は保存し、先頭が動いたブランチだけ取り直す。2 回目からは画面の手元の分をすぐ出す
- PR・Issue の本文は取り込みで受け取った分を保存しておき、行を開いたときだけ読む。Markdown の部品（marked・DOMPurify）も開いたときに初めて読み込む

**機能**（gh-catchup と同じ）：未読と「ここまで見た」、🤖 の判定（本文の Generated with Claude Code・`claude` ラベル・`claude/` ブランチ・`Co-Authored-By: Claude`・スカッシュ元の PR）、「自分の番」のバッジ（マージ待ち・CI 失敗・draft・N 日動きなし）、ウォッチするブランチ（マージ済み・削除済みは自動で外す）、リポジトリのタグ（接頭辞を取った短い名前・まとまりごとの色・リポジトリごとの表示名と色の上書き）、ブランチの木。設定（⚙）で、ブランチの木の幹の並び（初期値 `main ← release/* ← develop`。並びに入るブランチは PR の向きより優先）も決められる。絞り込みのリポジトリ選びの中のタグは、押すと絞り込みになる（ペインは開かない）

**取り込みの入口**

- `/api/github/sync`（`src/app/api/github/sync/route.ts`）。合言葉 `GH_SYNC_SECRET`（DB 側は Vault の `gh_sync_secret`）が合うときだけ動き、すぐ 202 を返して、取り込みは返したあとに続ける。proxy のログイン判定は通さない
- 取り込みの本体は `src/lib/gh/`（`sync.ts`・`tree.ts`・`github.ts`）。書き込みは `gh_begin_sync` で始めて `gh_finish_sync` で 1 回で書く。同時には 1 つしか走らない
- レート制限の残りが 1500 を切ると 5 分、500 を切ると 15 分、100 を切るとリセットまで、自動の取り込みを飛ばす（`gh_settings.next_sync_at`）
- 取り込みの記録は `gh_sync_log`。トークンの権限が足りずに一部だけ取れなかったときは `warning` に残り、画面の上にも出る

**トークン**：fine-grained PAT を Resource owner ごとに作る（`NEXT_PUBLIC_` を付けず、サーバー側でだけ使う）。

| 環境変数 | Resource owner |
|---|---|
| `GITHUB_TOKEN_ORG` | e-value-inc |
| `GITHUB_TOKEN_USER` | inaba-env |

要る権限（Repository permissions、どれも Read-only）：

| 権限 | 使うところ |
|---|---|
| Metadata | 必須 |
| Issues | Issue の一覧・本文 |
| Pull requests | PR の一覧・本文・ブランチの木の PR |
| Contents | ウォッチ中のブランチのコミット、ブランチの一覧、↑↓ |
| Commit statuses | CI の結果（✓ ✗） |

GitHub Actions の結果（check runs）は fine-grained PAT では「Commit statuses」と別扱いのことがある。CI が出ないときは `gh_sync_log.warning` を見る。

## ローカルで動かす

```bash
supabase start              # マイグレーションと supabase/seed.sql が入る
cp .env.example .env.local  # 値は supabase status で確認して埋める
npm run dev
```

ローカルでは IP ヘッダーが付かないので、`curl -H "x-real-ip: <ALLOWED_IPS の1つ>"` で確認する。

## 本番

- Supabase：本番プロジェクトに `supabase link` → `supabase db push`
- Vercel：環境変数に `.env.example` の値を設定する（`SUPABASE_SECRET_KEY`・`GITHUB_TOKEN_*`・`GH_SYNC_SECRET` には `NEXT_PUBLIC_` を付けない）。関数は Supabase と同じ東京（`vercel.json` の `hnd1`）で動かす。米国東部（既定）だと Supabase を 1 回読むたびに往復 0.15 秒ほどかかる
- `/github` の取り込み：`supabase/snippets/gh_sync_setup.sql` の `<URL>`（`https://inbjournal.vercel.app/api/github/sync`）と `<SECRET>`（`GH_SYNC_SECRET` と同じ値）を埋めて、本番の SQL Editor で 1 回流す（Vault に入れ、pg_cron に 2 分おきの起動を登録する）
- Supabase Auth：新規登録（Sign ups）を無効にし、本人のユーザーを作ってから `scripts/set-owner-password.sh` でパスワードを付ける
