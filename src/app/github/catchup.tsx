"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  addRepo, addWatch, getBody, getTree, markSeen, pollGithub, removeRepo, removeWatch, requestSync, saveSettings,
} from "./actions";

// GitHub の Issue・PR・ウォッチ中のブランチの動きを、日付で区切ったタイムラインで出す（~/dev/gh-catchup から移した画面）。
// 最初の表示はページに埋め込まれた保存分（gh_state）だけで描き、新しい分は gh_changes を読み直して足す

// ---------- 型 ----------
type Item = {
  id: string; repo: string; number: number; kind: "issue" | "pr"; title: string; state: string;
  is_draft: boolean; author: string | null; created_at: string; updated_at: string; closed_at: string | null;
  merged_at: string | null; head_ref: string | null; base_ref: string | null; labels: string[]; ci_state: string | null;
  claude: string | null; commit_count: number | null;
};
type Commit = { repo: string; branch: string; oid: string; headline: string; committed_at: string; ci_state: string | null; claude: string | null };
type Watch = { id: number; repo: string; branch: string; added_at: string; synced_at: string | null; removed_at?: string | null; removed_reason?: string | null };
type Repo = { name: string; synced_at: string | null; oldest_loaded: string | null };
type SyncLog = { id: number; kind: string; started_at: string; ms: number; requests: number; items: number; commits: number; rate_remaining: number | null; error: string | null; warning: string | null };
type Settings = {
  last_seen: string | null; stale_days: number; repo_prefixes: string[]; repo_aliases: Record<string, string>;
  repo_groups: Record<string, string>; tree_order: string[]; rate_remaining: number | null; rate_reset: string | null;
  next_sync_at: string | null; running_kind: string | null; running_since: string | null;
};
type Meta = { repos: Repo[]; watches: Watch[]; removed_watches: Watch[]; settings: Settings; last_sync: SyncLog | null; now: string };
// 行はキー名を繰り返さないよう配列で、リポジトリ（コミットはリポジトリとブランチ）ごとにまとめて届く。時刻は UNIX 秒。
// 並びは DB の gh_rows と合わせる
type ItemTuple = [string, number, "issue" | "pr", string, string, boolean, string | null, number, number, number | null, number | null, string | null, string | null, string[], string | null, string | null, number | null];
type CommitTuple = [string, string, number, string | null, string | null];
export type GhState = { items: [string, ItemTuple[]][]; commits: [string, string, CommitTuple[]][]; cursor: number; meta: Meta };

/** UNIX 秒を「秒までの UTC」の文字列にする（文字列のまま大小を比べるため） */
const ts = (n: number | null) => (n == null ? null : new Date(n * 1000).toISOString().replace(".000Z", "Z"));
function decodeItems(groups: GhState["items"]): Item[] {
  return groups.flatMap(([repo, rows]) => rows.map(([id, number, kind, title, state, is_draft, author, c, u, cl, m, head_ref, base_ref, labels, ci_state, claude, commit_count]) => ({
    id, repo, number, kind, title, state, is_draft, author, created_at: ts(c)!, updated_at: ts(u)!, closed_at: ts(cl), merged_at: ts(m),
    head_ref, base_ref, labels, ci_state, claude, commit_count,
  })));
}
function decodeCommits(groups: GhState["commits"]): Commit[] {
  return groups.flatMap(([repo, branch, rows]) => rows.map(([oid, headline, at, ci_state, claude]) => ({ repo, branch, oid, headline, committed_at: ts(at)!, ci_state, claude })));
}

type Step = { action: "作成" | "マージ" | "クローズ"; time: string };
type MergedCommit = Commit & { branches: string[] };
type Icon = "pr" | "draft" | "merged" | "pr-closed" | "issue" | "issue-closed" | "commit";
/** タイムラインの 1 行。同じ日の同じ PR・Issue の出来事、または PR に属さないコミットのまとまり */
type Row = {
  key: string; day: string; time: string; repo: string; icon: Icon; number?: number; title: string; url: string;
  claude: string | null; steps: Step[]; commits: MergedCommit[]; item?: Item; branch?: string; unread: boolean;
};

// ---------- 小物 ----------
/** DB の時刻（+00:00・小数秒つき）を、行の時刻と同じ「秒までの UTC」にそろえる（文字列のまま大小を比べるため） */
const z = (s: string | null | undefined) => (s ? new Date(s).toISOString().replace(/\.\d{3}Z$/, "Z") : null);
const t = (s: string) => Date.parse(s);
// 時刻・日付は日本時間で出す。サーバー（Vercel は UTC）とブラウザで同じ文字にしないと、描画の引き継ぎ（hydration）でずれて描き直しになる
const JST_MS = 9 * 3_600_000;
const jst = (s: string) => new Date(Date.parse(s) + JST_MS); // getUTC* で日本時間の値が取れる
const p2 = (n: number) => String(n).padStart(2, "0");
const hm = (s: string) => { const d = jst(s); return `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`; };
const fmt = (s: string) => { const d = jst(s); return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${hm(s)}`; };
const dayKey = (s: string) => { const d = jst(s); return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`; };
function dayLabel(key: string) {
  const today = dayKey(new Date().toISOString());
  const yest = dayKey(new Date(Date.now() - 86_400_000).toISOString());
  const d = new Date(key + "T00:00:00Z");
  const md = `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${"日月火水木金土"[d.getUTCDay()]}）`;
  return key === today ? `今日 ${md}` : key === yest ? `昨日 ${md}` : md;
}
const ago = (s: string) => {
  const m = Math.round((Date.now() - t(s)) / 60000);
  if (m < 1) return "たった今";
  if (m < 60) return `${m}分前`;
  if (m < 60 * 24) return `${Math.round(m / 60)}時間前`;
  return `${Math.round(m / 1440)}日前`;
};
const short = (repo: string) => repo.split("/")[1];
const itemUrl = (i: Item) => `https://github.com/${i.repo}/${i.kind === "pr" ? "pull" : "issues"}/${i.number}`;
const commitUrl = (c: Commit) => `https://github.com/${c.repo}/commit/${c.oid}`;
const CI: Record<string, [string, string, string]> = {
  SUCCESS: ["✓", "ok", "CI 通過"], FAILURE: ["✗", "ng", "CI 失敗"], ERROR: ["✗", "ng", "CI エラー"],
  PENDING: ["●", "wait", "CI 実行中"], EXPECTED: ["●", "wait", "CI 待ち"],
};
function CiBadge({ s, label }: { s: string | null; label?: boolean }) {
  if (!s) return label ? <span className="muted">CI なし</span> : null;
  const [mark, cls, text] = CI[s] ?? ["?", "", s];
  return <span className={`ci ${cls}`} title={text}>{mark}{label ? ` ${text}` : ""}</span>;
}
function Bot({ why }: { why: string | null | undefined }) {
  return why ? <span className="bot" title={`Claude が作成（${why}で判定）`}>🤖</span> : null;
}

function normMeta(m: Meta): Meta {
  const w = (x: Watch): Watch => ({ ...x, added_at: z(x.added_at)!, synced_at: z(x.synced_at), removed_at: z(x.removed_at) });
  return {
    ...m,
    repos: m.repos.map((r) => ({ ...r, synced_at: z(r.synced_at), oldest_loaded: z(r.oldest_loaded) })),
    watches: m.watches.map(w), removed_watches: m.removed_watches.map(w),
    settings: { ...m.settings, last_seen: z(m.settings.last_seen) },
    last_sync: m.last_sync ? { ...m.last_sync, started_at: z(m.last_sync.started_at)! } : null,
  };
}

// ---------- リポジトリのタグ（共通の接頭辞を取った短い名前・接頭辞ごとの色） ----------
const PALETTE = [
  { bg: "#ddf4ff", fg: "#0550ae", bd: "#b6e3ff" }, // 青
  { bg: "#fff1e5", fg: "#953800", bd: "#ffd8b5" }, // 橙
  { bg: "#dafbe1", fg: "#116329", bd: "#aceebb" }, // 緑
  { bg: "#fbefff", fg: "#6e40c9", bd: "#ecd8ff" }, // 紫
  { bg: "#ffeff7", fg: "#99286e", bd: "#ffd3eb" }, // 桃
  { bg: "#e7f7f5", fg: "#0a6b62", bd: "#b5ebe5" }, // 青緑
];
const NO_GROUP = { bg: "#f6f8fa", fg: "#57606a", bd: "#d0d7de" };
type TagInfo = { label: string; group: string | null; color: typeof NO_GROUP };
/** 一番長く一致する接頭辞を取る。接頭辞そのもの（nakadai_ に対する nakadai）はそのまま出す */
function makeTagger(prefixes: string[], aliases: Record<string, string> = {}, groups: Record<string, string> = {}) {
  const sorted = [...prefixes].sort((a, b) => b.length - a.length);
  const groupOf = (p: string) => p.split(/[_\-/]/).filter(Boolean).at(-1) ?? p;
  const cache = new Map<string, TagInfo>();
  return (repo: string): TagInfo => {
    const hit = cache.get(repo);
    if (hit) return hit;
    const name = short(repo);
    let info: TagInfo = { label: name, group: null, color: NO_GROUP };
    for (const p of sorted) {
      if (info.group) break;
      const bare = p.replace(/[_\-]+$/, "");
      if ((name.startsWith(p) && name.length > p.length) || name === bare) {
        const label = name === bare ? name : name.slice(p.length);
        info = { label, group: groupOf(p), color: PALETTE[prefixes.indexOf(p) % PALETTE.length] };
      }
    }
    // リポジトリごとの上書き：まとまり（色）と表示名
    const gp = groups[repo];
    if (gp && prefixes.includes(gp)) info = { ...info, group: groupOf(gp), color: PALETTE[prefixes.indexOf(gp) % PALETTE.length] };
    if (aliases[repo]) info = { ...info, label: aliases[repo] };
    cache.set(repo, info);
    return info;
  };
}
const TaggerContext = React.createContext<(repo: string) => TagInfo>(makeTagger([]));
/** タグを押したときにブランチの木のペインを開く（行のリンクは開かない）。null の中では開かない */
const OpenRepoContext = React.createContext<((repo: string) => void) | null>(null);
function RepoTag({ repo, onClick, active }: { repo: string; onClick?: () => void; active?: boolean }) {
  const info = React.useContext(TaggerContext)(repo);
  const openRepo = React.useContext(OpenRepoContext);
  const c = info.color;
  const handle = onClick ?? (openRepo ? () => openRepo(repo) : undefined);
  return (
    <span className={`rtag ${handle ? "clickable" : ""} ${active ? "active" : ""}`}
      onClick={handle ? (e) => { e.preventDefault(); e.stopPropagation(); handle(); } : undefined}
      style={{ background: c.bg, color: c.fg, borderColor: active ? c.fg : c.bd }}
      title={`${repo}${info.group ? `（${info.group}）` : ""}${handle && !onClick ? "：押すとブランチの木" : ""}`}>{info.label}</span>
  );
}

// ---------- アイコン（14px） ----------
const COLORS: Record<Icon, string> = {
  pr: "#1a7f37", draft: "#8c959f", merged: "#8250df", "pr-closed": "#cf222e", issue: "#1a7f37", "issue-closed": "#8250df", commit: "#57606a",
};
function Glyph({ icon }: { icon: Icon }) {
  const c = COLORS[icon];
  const p = { fill: "none", stroke: c, strokeWidth: 1.6, strokeLinecap: "round" as const };
  switch (icon) {
    case "pr": case "draft": case "pr-closed":
      return <svg width="14" height="14" viewBox="0 0 16 16"><circle cx="4" cy="3.5" r="1.8" {...p} /><circle cx="4" cy="12.5" r="1.8" {...p} /><path d="M4 5.3v5.4" {...p} /><circle cx="12" cy="12.5" r="1.8" {...p} /><path d="M12 10.7V6a2 2 0 0 0-2-2H7.5M9 2.5 7.5 4 9 5.5" {...p} /></svg>;
    case "merged":
      return <svg width="14" height="14" viewBox="0 0 16 16"><circle cx="4" cy="3.5" r="1.8" {...p} /><circle cx="4" cy="12.5" r="1.8" {...p} /><path d="M4 5.3v5.4M4 5.3c0 3 2.5 4.7 6.2 4.7" {...p} /><circle cx="12" cy="10" r="1.8" {...p} /></svg>;
    case "issue":
      return <svg width="14" height="14" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" {...p} /><circle cx="8" cy="8" r="1.3" fill={c} /></svg>;
    case "issue-closed":
      return <svg width="14" height="14" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" {...p} /><path d="M5.5 8.2 7.2 10l3.3-3.6" {...p} /></svg>;
    case "commit":
      return <svg width="14" height="14" viewBox="0 0 16 16"><path d="M1 8h3.5M11.5 8H15" {...p} /><circle cx="8" cy="8" r="3" {...p} /></svg>;
  }
}

// ---------- 行の組み立て ----------
const prNumberOf = (headline: string) => {
  const m = headline.match(/\(#(\d+)\)\s*$/) ?? headline.match(/^Merge pull request #(\d+)/);
  return m ? Number(m[1]) : null;
};

function buildRows(items: Item[], commits: Commit[], oldest: string | null, lastSeen: string | null): Row[] {
  const rows = new Map<string, Row>();
  const inRange = (s: string) => !oldest || s >= oldest;
  const byNumber = new Map<string, Item>();
  for (const i of items) byNumber.set(`${i.repo}#${i.number}`, i);
  // PR の元ブランチへのコミットはその PR のもの（開いている PR を優先）
  const byHead = new Map<string, Item>();
  for (const i of [...items].sort((a, b) => (a.updated_at < b.updated_at ? -1 : 1))) {
    if (i.kind !== "pr" || !i.head_ref) continue;
    const k = `${i.repo}:${i.head_ref}`;
    if (!byHead.has(k) || i.state === "OPEN" || byHead.get(k)!.state !== "OPEN") byHead.set(k, i);
  }

  const itemRow = (i: Item, day: string): Row => {
    const key = `${i.id}@${day}`;
    let r = rows.get(key);
    if (!r) {
      r = { key, day, time: "", repo: i.repo, icon: "pr", number: i.number, title: i.title, url: itemUrl(i), claude: i.claude, steps: [], commits: [], item: i, unread: false };
      rows.set(key, r);
    }
    return r;
  };

  // 作成・マージ・クローズだけを拾う（更新時刻が動いただけのものは出さない）
  for (const i of items) {
    const steps: Step[] = [{ action: "作成", time: i.created_at }];
    if (i.merged_at) steps.push({ action: "マージ", time: i.merged_at });
    else if (i.closed_at && i.state !== "OPEN") steps.push({ action: "クローズ", time: i.closed_at });
    for (const s of steps) if (inRange(s.time)) itemRow(i, dayKey(s.time)).steps.push(s);
  }

  // コミット：同じ oid は 1 つに。PR に属すもの（スカッシュの「(#123)」など）はその PR の行に入れる
  const merged = new Map<string, MergedCommit>();
  for (const c of commits) {
    if (!inRange(c.committed_at)) continue;
    const k = `${c.repo}:${c.oid}`;
    const m = merged.get(k);
    if (m) m.branches.push(c.branch); else merged.set(k, { ...c, branches: [c.branch] });
  }
  for (const c of merged.values()) {
    const day = dayKey(c.committed_at);
    const n = prNumberOf(c.headline);
    const pr = (n != null ? byNumber.get(`${c.repo}#${n}`) : undefined)
      ?? c.branches.map((b) => byHead.get(`${c.repo}:${b}`)).find(Boolean);
    if (pr) { itemRow(pr, day).commits.push(c); continue; }
    const branch = c.branches.join(", ");
    const key = `commits:${c.repo}:${branch}@${day}`;
    let r = rows.get(key);
    if (!r) {
      r = { key, day, time: "", repo: c.repo, icon: "commit", title: "", url: commitUrl(c), claude: null, steps: [], commits: [], branch, unread: false };
      rows.set(key, r);
    }
    r.commits.push(c);
  }

  for (const r of rows.values()) {
    r.steps.sort((a, b) => (a.time < b.time ? -1 : 1));
    r.commits.sort((a, b) => (a.committed_at < b.committed_at ? 1 : -1));
    const times = [...r.steps.map((s) => s.time), ...r.commits.map((c) => c.committed_at)];
    r.time = times.reduce((a, b) => (a > b ? a : b));
    r.unread = !!lastSeen && times.some((x) => x > lastSeen);
    if (r.item) {
      const i = r.item;
      const did = (a: Step["action"]) => r.steps.some((s) => s.action === a);
      r.icon = i.kind === "issue"
        ? (did("クローズ") ? "issue-closed" : "issue")
        : did("マージ") ? "merged" : did("クローズ") ? "pr-closed" : i.is_draft && i.state === "OPEN" ? "draft" : "pr";
    } else {
      const n = r.commits.length;
      r.title = n === 1 ? r.commits[0].headline : `${r.branch} に ${n} コミット`;
      // 1 件ならそのコミット、まとめた行はそのブランチのコミット一覧
      r.url = n === 1 ? commitUrl(r.commits[0]) : `https://github.com/${r.repo}/commits/${encodeURI(r.commits[0].branches[0])}`;
      const bots = r.commits.filter((c) => c.claude).length;
      r.claude = bots === n ? "コミット" : null;
    }
  }
  return [...rows.values()].sort((a, b) => (a.time < b.time ? 1 : -1));
}

/** 「作成 → マージ（コミット 4）」のような流れの文 */
function flowText(r: Row): string {
  if (!r.item) return r.commits.length === 1 ? `${r.branch} にコミット` : "";
  const parts: string[] = r.steps.map((s) => s.action);
  let text = parts.join(" → ");
  if (r.item.kind === "pr" && parts.includes("マージ") && r.item.commit_count) text += `（コミット ${r.item.commit_count}）`;
  const head = r.item.head_ref;
  const own = r.commits.filter((c) => head && c.branches.includes(head));
  const landed = r.commits.filter((c) => !own.includes(c));
  if (own.length) text += `${text ? " → " : ""}コミット ${own.length}`;
  if (landed.length) {
    const br = [...new Set(landed.flatMap((c) => c.branches))].join(", ");
    text += `${text ? " → " : ""}${br} に反映`;
  }
  return text;
}

const commitKey = (c: Commit) => `${c.repo}:${c.branch}:${c.oid}`;
const FIRST_ROWS = 40;
const POLL_IDLE_MS = 30_000;  // ふだんの読み直し（取り込みは 2 分おきなので、届いてから 30 秒以内に出る）
const POLL_BUSY_MS = 2_000;   // 「更新」などを押したあと、取り込みが終わるまで

// ---------- 画面 ----------
/** データが届くまでの表示。page.tsx の Suspense の fallback に置き、このファイルの JS をデータより先に読み込ませる */
export function CatchupLoading() {
  return <p className="ghc-loading">読み込み中…</p>;
}

export function Catchup({ initialJson }: { initialJson: string }) {
  const [initial] = useState<GhState>(() => JSON.parse(initialJson));
  const [items, setItems] = useState<Map<string, Item>>(() => new Map(decodeItems(initial.items).map((i) => [i.id, i])));
  const [commits, setCommits] = useState<Map<string, Commit>>(() => new Map(decodeCommits(initial.commits).map((c) => [commitKey(c), c])));
  const [meta, setMeta] = useState<Meta>(() => normMeta(initial.meta));
  const cursor = useRef(initial.cursor);
  const { repos, watches, removed_watches: removedWatches, settings, last_sync: lastSync } = meta;
  const lastSeen = settings.last_seen;
  const staleDays = settings.stale_days;
  const tagger = useMemo(() => makeTagger(settings.repo_prefixes, settings.repo_aliases, settings.repo_groups), [settings.repo_prefixes, settings.repo_aliases, settings.repo_groups]);
  // 押してから取り込みが始まるまでの間も「取り込み中」と出す
  const [kicked, setKicked] = useState<{ kind: string; at: number; cursor: number } | null>(null);
  const syncing = settings.running_kind ?? kicked?.kind ?? null;
  const [paintMs, setPaintMs] = useState<number | null>(null);
  const [flash, setFlash] = useState<Set<string>>(new Set());
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [panel, setPanel] = useState<string | null>(null); // turn:<key> | settings | repo:<owner/name>
  const [trees, setTrees] = useState<Record<string, TreeState>>({});
  const [actionError, setActionError] = useState("");

  const patchSettings = (p: Partial<Settings>) => setMeta((m) => ({ ...m, settings: { ...m.settings, ...p } }));

  // ---------- 読み直し（増えた行だけ） ----------
  const polling = useRef(false);
  const poll = useCallback(async () => {
    if (polling.current) return;
    polling.current = true;
    try {
      const d = (await pollGithub(cursor.current)) as unknown as GhState;
      const newItems = decodeItems(d.items ?? []);
      const newCommits = decodeCommits(d.commits ?? []);
      if (newItems.length) setItems((prev) => { const m = new Map(prev); for (const i of newItems) m.set(i.id, i); return m; });
      if (newCommits.length) setCommits((prev) => { const m = new Map(prev); for (const c of newCommits) m.set(commitKey(c), c); return m; });
      cursor.current = Math.max(cursor.current, d.cursor);
      setMeta(normMeta(d.meta));
      const keys = new Set<string>([...newItems.map((i) => i.id), ...newCommits.map((c) => c.oid)]);
      if (keys.size) { setFlash(keys); setTimeout(() => setFlash(new Set()), 4000); }
      setKicked((k) => (k && (d.cursor > k.cursor || Date.now() - k.at > 90_000) && !d.meta.settings.running_kind ? null : k));
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      polling.current = false;
    }
  }, []);

  const busy = !!syncing;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const loop = () => {
      timer = setTimeout(async () => {
        if (document.visibilityState === "visible") await poll();
        loop();
      }, busy ? POLL_BUSY_MS : POLL_IDLE_MS);
    };
    loop();
    // 別のタブから戻ってきたら、すぐに読み直す
    const onVisible = () => { if (document.visibilityState === "visible") poll(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [busy, poll]);

  // 初期表示までの時間（ページを開き始めてから、最初の描画まで）
  useEffect(() => {
    requestAnimationFrame(() => setPaintMs(Math.round(performance.now())));
  }, []);

  // ---------- ブランチの木 ----------
  const treePolls = useRef(new Set<string>());
  const loadTree = useCallback(async (repo: string, force: boolean, openedAt?: number) => {
    const d = (await getTree(repo, force)) as unknown as TreeState;
    setTrees((prev) => {
      const p = prev[repo] ?? {};
      return { ...prev, [repo]: { ...p, ...d, shown_ms: p.shown_ms ?? (openedAt != null ? Math.round(performance.now() - openedAt) : undefined) } };
    });
    // 取り直し中なら、終わるまで読み直す
    if (d.refreshing && !treePolls.current.has(repo)) {
      treePolls.current.add(repo);
      const started = Date.now();
      const tick = async () => {
        const x = (await getTree(repo, false).catch(() => null)) as unknown as TreeState | null;
        if (x) setTrees((prev) => ({ ...prev, [repo]: { ...prev[repo], ...x } }));
        if (x?.refreshing && Date.now() - started < 120_000) setTimeout(tick, 1500);
        else treePolls.current.delete(repo);
      };
      setTimeout(tick, 1500);
    }
  }, []);
  const openRepo = useCallback((repo: string) => {
    setPanel(`repo:${repo}`);
    const t0 = performance.now();
    // 2 回目からは手元の分をすぐ出す（表示までの時間はここで決まる）。そのうえで保存分を読み直し、古ければ裏で取り直す
    setTrees((prev) => (prev[repo]?.data ? { ...prev, [repo]: { ...prev[repo], shown_ms: Math.round(performance.now() - t0) } } : { ...prev, [repo]: { ...(prev[repo] ?? {}), shown_ms: undefined } }));
    loadTree(repo, false, t0).catch((e) => setTrees((prev) => ({ ...prev, [repo]: { ...prev[repo], error: String(e.message ?? e) } })));
  }, [loadTree]);

  // 絞り込み（よく使うものだけ表に出す）
  const [fRepo, setFRepo] = useState("");
  const [fBot, setFBot] = useState<"all" | "bot" | "human">("all");
  const [fUnread, setFUnread] = useState(false);
  const [fTypes, setFTypes] = useState<Set<string>>(new Set(["pr", "issue", "commit"]));
  // 最初は画面に収まるぶんだけ描き、描いたあとで 200 行まで足す（最初の HTML と描画を軽くするため）
  const [limit, setLimit] = useState(FIRST_ROWS);
  useEffect(() => {
    const id = requestAnimationFrame(() => setTimeout(() => setLimit((l) => Math.max(l, 200)), 0));
    return () => cancelAnimationFrame(id);
  }, []);

  const repoNames = useMemo(() => new Set(repos.map((r) => r.name)), [repos]);
  const oldest = useMemo(() => repos.map((r) => r.oldest_loaded).filter((x): x is string => !!x).sort()[0] ?? null, [repos]);
  const allRows = useMemo(
    () => buildRows([...items.values()].filter((i) => repoNames.has(i.repo)), [...commits.values()], oldest, lastSeen),
    [items, commits, repoNames, oldest, lastSeen],
  );
  const typeOf = (r: Row) => (r.item ? r.item.kind : "commit");
  const rows = allRows.filter((r) =>
    (!fRepo || r.repo === fRepo) && fTypes.has(typeOf(r)) &&
    (fBot === "all" || (fBot === "bot" ? !!r.claude : !r.claude)) && (!fUnread || r.unread));
  const unreadCount = allRows.filter((r) => r.unread).length;

  // 自分の番
  const turn = useMemo(() => {
    const open = [...items.values()].filter((i) => i.state === "OPEN" && repoNames.has(i.repo));
    const prs = open.filter((i) => i.kind === "pr");
    const byUpd = (a: Item, b: Item) => (a.updated_at < b.updated_at ? 1 : -1);
    // eslint-disable-next-line react-hooks/purity -- 「N 日動きなし」は今の時刻で決まる
    const staleLine = Date.now() - staleDays * 86_400_000;
    return [
      { key: "merge", short: "マージ待ち", label: "マージ待ち（CI 通過・draft でない）", list: prs.filter((p) => !p.is_draft && (p.ci_state === "SUCCESS" || p.ci_state == null)).sort(byUpd) },
      { key: "ci", short: "CI 失敗", label: "CI が落ちている", list: prs.filter((p) => p.ci_state === "FAILURE" || p.ci_state === "ERROR").sort(byUpd) },
      { key: "draft", short: "draft", label: "draft（claude-runner など）", list: prs.filter((p) => p.is_draft).sort(byUpd) },
      { key: "stale", short: `${staleDays}日動きなし`, label: `${staleDays} 日以上動きがない PR`, list: prs.filter((i) => t(i.updated_at) < staleLine).sort((a, b) => (a.updated_at > b.updated_at ? 1 : -1)) },
    ];
  }, [items, repoNames, staleDays]);

  // ウォッチの件数（前回見たあと）
  const watchStats = (w: Watch) => {
    const cs = [...commits.values()].filter((c) => c.repo === w.repo && c.branch === w.branch);
    const newC = cs.filter((c) => lastSeen && c.committed_at > lastSeen);
    const prs = [...items.values()].filter((i) => i.kind === "pr" && i.repo === w.repo && i.base_ref === w.branch);
    const newPr = prs.filter((p) => lastSeen && (p.created_at > lastSeen || (p.merged_at && p.merged_at > lastSeen)));
    const head = cs.sort((a, b) => (a.committed_at < b.committed_at ? 1 : -1))[0];
    return { newC: newC.length, newBot: newC.filter((c) => c.claude).length, newPr: newPr.length, head };
  };
  const hotWatches = watches.map((w) => ({ w, s: watchStats(w) })).filter((x) => x.s.newC + x.s.newPr > 0);

  const run = (f: () => Promise<unknown>) => f().catch((e) => setActionError(e instanceof Error ? e.message : String(e)));
  const onMarkSeen = () => run(async () => patchSettings({ last_seen: z(await markSeen()) }));
  const kick = (kind: "manual" | "older") => run(async () => {
    setKicked({ kind, at: Date.now(), cursor: cursor.current });
    await requestSync(kind);
    poll();
  });

  // 日付の見出し・「ここから上が未読」の線を挟みながら描く
  const out: React.ReactElement[] = [];
  let prevDay = "";
  let dividerDone = !lastSeen || fUnread;
  const shown = rows.slice(0, limit);
  const dayCounts = new Map<string, number>();
  for (const r of shown) dayCounts.set(r.day, (dayCounts.get(r.day) ?? 0) + 1);
  for (const r of shown) {
    if (!dividerDone && !r.unread) {
      dividerDone = true;
      if (out.length) out.push(<div key="divider" className="divider"><span>ここから上が未読　／　前回見た {fmt(lastSeen!)}</span></div>);
    }
    if (r.day !== prevDay) {
      out.push(<div key={`d:${r.day}`} className="day"><span>{dayLabel(r.day)}</span><span className="muted">{dayCounts.get(r.day)} 件</span></div>);
      prevDay = r.day;
    }
    const isFlash = (r.item && flash.has(r.item.id)) || r.commits.some((c) => flash.has(c.oid));
    out.push(<TimelineRow key={r.key} r={r} open={openKey === r.key} flash={!!isFlash} onToggle={() => setOpenKey(openKey === r.key ? null : r.key)} />);
  }

  const activePanel = panel?.startsWith("turn:") ? turn.find((g) => `turn:${g.key}` === panel) : null;
  const syncTitle = lastSync ? `最終 ${fmt(lastSync.started_at)}・${(lastSync.ms / 1000).toFixed(1)} 秒・${lastSync.requests} リクエスト${settings.rate_remaining != null ? `・残り ${settings.rate_remaining}` : ""}` : "";

  return (
    <TaggerContext.Provider value={tagger}>
    <OpenRepoContext.Provider value={openRepo}>
    <div className="ghc">
      <header>
        <div className="bar">
          <Link href="/" className="back" title="記録へ">‹</Link>
          <h1>GitHub</h1>
          <span className="unread-count" title="前回見たあとに動いたもの">未読 <b>{unreadCount}</b></span>
          <button className="ghost" onClick={onMarkSeen} title={`前回見た：${lastSeen ? fmt(lastSeen) : "-"}`}>ここまで見た</button>
          <span className="grow" />
          {turn.map((g) => (
            <button key={g.key} className={`chip ${g.key === "ci" && g.list.length ? "chip-ng" : ""} ${panel === `turn:${g.key}` ? "on" : ""}`}
              onClick={() => setPanel(panel === `turn:${g.key}` ? null : `turn:${g.key}`)}>
              {g.short} <b>{g.list.length}</b>
            </button>
          ))}
          <span className="sep" />
          <button className="ghost" onClick={() => kick("manual")} disabled={!!syncing} title={syncTitle} suppressHydrationWarning>
            {syncing ? (syncing === "older" ? "さかのぼり中…" : "取り込み中…") : `⟳ ${lastSync ? ago(lastSync.started_at) : "更新"}`}
          </button>
          <button className={`ghost ${panel === "settings" ? "on" : ""}`} onClick={() => setPanel(panel === "settings" ? null : "settings")} title="ウォッチ・リポジトリ・設定">⚙</button>
        </div>
        {lastSync?.error && <div className="err small bar-note">取り込みでエラー：{lastSync.error}</div>}
        {lastSync?.warning && <div className="warn small bar-note">一部を取れていません：{lastSync.warning}</div>}
        {actionError && <div className="err small bar-note">{actionError} <button className="x" onClick={() => setActionError("")}>×</button></div>}
      </header>

      <div className="page">
        <div className="filters">
          <RepoPicker repos={repos} value={fRepo} onChange={setFRepo} />
          <div className="seg">
            {([["all", "すべて"], ["bot", "🤖"], ["human", "人"]] as const).map(([v, l]) => (
              <button key={v} className={fBot === v ? "on" : ""} onClick={() => setFBot(v)}>{l}</button>
            ))}
          </div>
          <label><input type="checkbox" checked={fUnread} onChange={() => setFUnread(!fUnread)} />未読だけ</label>
          <details className="more-filters">
            <summary>種類</summary>
            <div>
              {([["pr", "PR"], ["issue", "Issue"], ["commit", "コミット"]] as const).map(([k, l]) => (
                <label key={k}><input type="checkbox" checked={fTypes.has(k)} onChange={() => setFTypes(toggle(fTypes, k))} />{l}</label>
              ))}
            </div>
          </details>
          <span className="grow" />
          {hotWatches.map(({ w, s }) => (
            <span key={w.id} className="watch-chip" title={`${w.repo} ${w.branch}：前回見たあと`}>
              <code>{w.branch}</code> {s.newC ? `${s.newC} コミット` : ""}{s.newC && s.newPr ? "・" : ""}{s.newPr ? `PR ${s.newPr}` : ""}
            </span>
          ))}
        </div>

        <div className="timeline">
          {out.length ? out : <p className="muted pad">{repos.every((r) => !r.synced_at) ? "まだ取り込んでいません。⟳ を押すか、次の自動の取り込み（2 分おき）を待ってください" : "該当なし"}</p>}
        </div>
        <div className="more">
          {rows.length > limit && <button className="ghost" onClick={() => setLimit(limit + 200)}>表示を増やす（あと {rows.length - limit} 件）</button>}
          <button className="ghost" onClick={() => kick("older")} disabled={!!syncing}>さらに 14 日さかのぼる（{oldest ? fmt(oldest) : ""} より前）</button>
        </div>
        <p className="muted small center">初期表示 {paintMs ?? "-"} ms・キャッシュ {items.size + commits.size} 件</p>
      </div>

      {panel && (
        <div className={`drawer ${panel.startsWith("repo:") ? "wide" : ""}`}>
          <button className="x close" onClick={() => setPanel(null)}>×</button>
          {activePanel && (
            <section>
              <h2>{activePanel.label} <span className="muted">{activePanel.list.length}</span></h2>
              {activePanel.list.map((i) => (
                <a key={i.id} className="turn-row" href={itemUrl(i)} target="_blank" rel="noopener noreferrer">
                  <Glyph icon={i.kind === "issue" ? "issue" : i.is_draft ? "draft" : "pr"} />
                  <RepoTag repo={i.repo} /><span className="num">#{i.number}</span>
                  <span className="title">{i.title}<Bot why={i.claude} /></span>
                  <span className="muted small">{ago(i.updated_at)}</span>
                  <CiBadge s={i.kind === "pr" ? i.ci_state : null} />
                </a>
              ))}
              {activePanel.key === "stale" && (
                <label className="muted small">動きなしとみなす日数 <input type="number" min={1} value={staleDays} style={{ width: 48 }}
                  onChange={(e) => { const v = Number(e.target.value); if (v >= 1) { patchSettings({ stale_days: v }); run(() => saveSettings({ stale_days: v })); } }} /></label>
              )}
            </section>
          )}
          {panel.startsWith("repo:") && (
            <RepoPane repo={panel.slice(5)} tree={trees[panel.slice(5)]} items={items} watches={watches} order={settings.tree_order}
              onRefresh={() => { const r = panel.slice(5); setTrees((p) => ({ ...p, [r]: { ...p[r], refreshing: true } })); run(() => loadTree(r, true)); }}
              onWatch={(repo, branch) => run(async () => { setKicked({ kind: "manual", at: Date.now(), cursor: cursor.current }); await addWatch(repo, branch); await poll(); })} />
          )}
          {panel === "settings" && (
            <>
              <PrefixSettings prefixes={settings.repo_prefixes} aliases={settings.repo_aliases} groups={settings.repo_groups} repos={repos}
                onSave={(p, a, g) => { patchSettings({ repo_prefixes: p, repo_aliases: a, repo_groups: g }); run(() => saveSettings({ repo_prefixes: p, repo_aliases: a, repo_groups: g })); }} />
              <TreeOrderSettings order={settings.tree_order}
                onSave={(o) => { patchSettings({ tree_order: o }); run(() => saveSettings({ tree_order: o })); }} />
              <WatchPanel repos={repos} watches={watches} removed={removedWatches} stats={watchStats} trees={trees}
                loadTree={(r) => run(() => loadTree(r, false))}
                onAdd={(repo, branch) => run(async () => { setKicked({ kind: "manual", at: Date.now(), cursor: cursor.current }); await addWatch(repo, branch); await poll(); })}
                onRemove={(id) => run(async () => { await removeWatch(id); await poll(); })} />
              <RepoPanel repos={repos}
                onAdd={async (name) => { const r = await addRepo(name); if (!r.error) { setKicked({ kind: "manual", at: Date.now(), cursor: cursor.current }); await poll(); } return r.error ?? ""; }}
                onRemove={(name) => run(async () => { await removeRepo(name); await poll(); })} />
              <p className="muted small">最終取り込み：{lastSync ? fmt(lastSync.started_at) : "-"}（{lastSync ? `${(lastSync.ms / 1000).toFixed(1)} 秒・${lastSync.requests} リクエスト` : ""}）／ レート制限の残り {settings.rate_remaining ?? "-"}
                {settings.next_sync_at && t(settings.next_sync_at) > t(meta.now) ? ` ／ 残りが少ないので次の自動の取り込みは ${fmt(settings.next_sync_at)}` : ""}</p>
            </>
          )}
        </div>
      )}
    </div>
    </OpenRepoContext.Provider>
    </TaggerContext.Provider>
  );
}

function TimelineRow({ r, open, flash, onToggle }: { r: Row; open: boolean; flash: boolean; onToggle: () => void }) {
  const flow = flowText(r);
  return (
    <div className={`tl ${r.unread ? "unread" : ""} ${open ? "open" : ""} ${flash ? "flash" : ""}`}>
      <div className="tl-line">
        <a className="tl-link" href={r.url} target="_blank" rel="noopener noreferrer">
          <span className="tl-time">{hm(r.time)}</span>
          <span className="tl-dot" style={{ borderColor: COLORS[r.icon] }}><Glyph icon={r.icon} /></span>
          <span className="tl-body">
            <RepoTag repo={r.repo} />
            {r.number != null && <span className="num">#{r.number}</span>}
            <span className="title">{r.title}</span>
            <Bot why={r.claude} />
            {flow && <span className="flow">{flow}</span>}
          </span>
        </a>
        <button className={`tl-toggle ${open ? "on" : ""}`} onClick={onToggle} title={open ? "詳細を閉じる" : "詳細を開く"} aria-expanded={open}>▸</button>
      </div>
      {open && <Detail r={r} />}
    </div>
  );
}

/** 本文。開いたときに保存分を 1 件だけ読む（2 回目からは手元の分をすぐ出す）。Markdown の部品は開いたときに初めて読み込む */
const bodyCache = new Map<string, string>();
async function renderMarkdown(md: string): Promise<string> {
  const [{ marked }, { default: DOMPurify }] = await Promise.all([import("marked"), import("dompurify")]);
  return DOMPurify.sanitize(marked.parse(md, { async: false, gfm: true, breaks: true }) as string);
}
function Body({ id }: { id: string }) {
  const [html, setHtml] = useState<string | null>(bodyCache.get(id) ?? null);
  const [err, setErr] = useState("");
  useEffect(() => {
    if (bodyCache.has(id)) return;
    getBody(id).then(async (b) => {
      const h = b ? await renderMarkdown(b) : "";
      bodyCache.set(id, h); setHtml(h);
    }).catch((e) => setErr(String(e.message ?? e)));
  }, [id]);
  if (err) return <div className="err small">本文を読めませんでした：{err}</div>;
  if (html == null) return <div className="muted small body-loading">本文を読み込み中…</div>;
  if (!html) return <div className="muted small">本文なし</div>;
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
}

function Detail({ r }: { r: Row }) {
  const i = r.item;
  return (
    <div className="detail">
      {i && (
        <dl>
          <dt>リポジトリ</dt><dd>{i.repo}</dd>
          <dt>流れ</dt><dd>{r.steps.map((s) => `${s.action} ${fmt(s.time)}`).join(" → ") || "この日はコミットだけ"}</dd>
          <dt>状態</dt><dd>{i.state === "OPEN" ? (i.is_draft ? "draft" : "開いている") : i.state === "MERGED" ? "マージ済み" : "クローズ"}{i.author ? `・作成者 ${i.author}` : ""}</dd>
          {i.kind === "pr" && <><dt>ブランチ</dt><dd><code>{i.head_ref}</code> → <code>{i.base_ref}</code>{i.commit_count ? `（コミット ${i.commit_count}）` : ""}</dd></>}
          {i.kind === "pr" && <><dt>CI</dt><dd><CiBadge s={i.ci_state} label /></dd></>}
          {i.labels.length > 0 && <><dt>ラベル</dt><dd>{i.labels.map((l) => <span key={l} className="label">{l}</span>)}</dd></>}
          {i.claude && <><dt>🤖</dt><dd>Claude が作成（{i.claude}で判定）</dd></>}
        </dl>
      )}
      {!i && <dl><dt>リポジトリ</dt><dd>{r.repo}</dd><dt>ブランチ</dt><dd><code>{r.branch}</code></dd></dl>}
      {r.commits.length > 0 && (
        <div className="commits">
          {i && <div className="muted small">ウォッチ中のブランチのコミット</div>}
          {r.commits.map((c) => (
            <a key={c.oid} href={commitUrl(c)} target="_blank" rel="noreferrer" className="commit">
              <span className="muted">{hm(c.committed_at)}</span> <code>{c.oid.slice(0, 7)}</code> {c.branches.join(", ") !== (r.branch ?? i?.head_ref) && <code>{c.branches.join(", ")}</code>}{" "}
              <span>{c.headline}</span> <Bot why={c.claude} /> <CiBadge s={c.ci_state} />
            </a>
          ))}
        </div>
      )}
      {i && <Body id={i.id} />}
      <a className="gh" href={r.url} target="_blank" rel="noreferrer">GitHub で開く ↗</a>
    </div>
  );
}

/** 絞り込みのリポジトリ選び。ここのタグは押すと絞り込みになり、ブランチの木のペインは開かない */
function RepoPicker({ repos, value, onChange }: { repos: Repo[]; value: string; onChange: (v: string) => void }) {
  const tagger = React.useContext(TaggerContext);
  const [open, setOpen] = useState(false);
  const groups = new Map<string, Repo[]>();
  const sorted = [...repos].sort((a, b) => tagger(a.name).label.localeCompare(tagger(b.name).label));
  for (const r of sorted) { const g = tagger(r.name).group ?? "その他"; groups.set(g, [...(groups.get(g) ?? []), r]); }
  const pick = (v: string) => { onChange(v); setOpen(false); };
  return (
    <OpenRepoContext.Provider value={null}>
      <span className="picker">
        <button onClick={() => setOpen(!open)}>{value ? <RepoTag repo={value} /> : "すべてのリポジトリ"} ▾</button>
        {value && <button className="x" onClick={() => onChange("")} title="絞り込みを外す">×</button>}
        {open && (
          <div className="picker-pop">
            <div className="picker-all" onClick={() => pick("")}>すべてのリポジトリ</div>
            {[...groups].map(([g, rs]) => (
              <div key={g} className="picker-group">
                <span className="muted small">{g}</span>
                <span>{rs.map((r) => <RepoTag key={r.name} repo={r.name} active={r.name === value} onClick={() => pick(r.name)} />)}</span>
              </div>
            ))}
          </div>
        )}
      </span>
    </OpenRepoContext.Provider>
  );
}

function PrefixSettings({ prefixes, aliases, groups, repos, onSave }: {
  prefixes: string[]; aliases: Record<string, string>; groups: Record<string, string>; repos: Repo[];
  onSave: (p: string[], a: Record<string, string>, g: Record<string, string>) => void;
}) {
  // 保存した値が変わったら（読み直しで届いたら）、編集中の欄も合わせる
  const [gr, setGr] = useState(groups);
  const [text, setText] = useState(prefixes.join(", "));
  const [al, setAl] = useState(aliases);
  const savedKey = JSON.stringify([prefixes, aliases, groups]);
  const [prevKey, setPrevKey] = useState(savedKey);
  if (savedKey !== prevKey) { setPrevKey(savedKey); setGr(groups); setText(prefixes.join(", ")); setAl(aliases); }
  const draft = text.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  const cleanAl = Object.fromEntries(Object.entries(al).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v));
  const cleanGr = Object.fromEntries(Object.entries(gr).filter(([, v]) => v && draft.includes(v)));
  const preview = makeTagger(draft, cleanAl, cleanGr);
  const auto = makeTagger(draft);
  const changed = draft.join(",") !== prefixes.join(",") || JSON.stringify(cleanAl) !== JSON.stringify(aliases) || JSON.stringify(cleanGr) !== JSON.stringify(groups);
  const groupName = (p: string) => p.split(/[_\-/]/).filter(Boolean).at(-1) ?? p;
  return (
    <section>
      <h2>リポジトリのタグ</h2>
      <p className="muted small">リポジトリ名から取る接頭辞（カンマ区切り）。一番長く一致するものを取り、接頭辞ごとに色を分ける。</p>
      <input className="wide" value={text} onChange={(e) => setText(e.target.value)} />
      <p className="muted small">リポジトリごとに、まとまり（色）と表示名を上書きできる（「自動」・空欄なら接頭辞どおり）。</p>
      <TaggerContext.Provider value={preview}>
        <OpenRepoContext.Provider value={null}>
          <div className="alias-list">
            {repos.map((r) => (
              <div key={r.name} className="alias-row">
                <span className="muted small" title={r.name}>{short(r.name)}</span>
                <RepoTag repo={r.name} />
                <select value={gr[r.name] ?? ""} onChange={(e) => setGr({ ...gr, [r.name]: e.target.value })}>
                  <option value="">自動（{auto(r.name).group ?? "なし"}）</option>
                  {draft.map((p) => <option key={p} value={p}>{groupName(p)}</option>)}
                </select>
                <input placeholder={auto(r.name).label} value={al[r.name] ?? ""} onChange={(e) => setAl({ ...al, [r.name]: e.target.value })} />
              </div>
            ))}
          </div>
        </OpenRepoContext.Provider>
      </TaggerContext.Provider>
      <button onClick={() => onSave(draft, cleanAl, cleanGr)} disabled={!changed}>保存</button>
    </section>
  );
}

/** ブランチの木の幹の並び（左が親）。git flow なら main ← release/* ← develop */
function TreeOrderSettings({ order, onSave }: { order: string[]; onSave: (o: string[]) => void }) {
  const [text, setText] = useState(order.join(" ← "));
  const [prev, setPrev] = useState(order.join(" ← "));
  if (order.join(" ← ") !== prev) { setPrev(order.join(" ← ")); setText(order.join(" ← ")); }
  const draft = text.split(/\s*(?:←|<-|,)\s*/).map((x) => x.trim()).filter(Boolean);
  return (
    <section>
      <h2>ブランチの木の並び</h2>
      <p className="muted small">左を親として、ブランチを順につなぐ（← かカンマで区切る。* は前方一致）。並びに入るブランチは PR の向きより優先する。並びに無いブランチは今までどおり PR の base ← head でつなぐ。</p>
      <div className="add">
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="main ← release/* ← develop" />
        <button onClick={() => onSave(draft)} disabled={draft.join(",") === order.join(",")}>保存</button>
      </div>
    </section>
  );
}

function toggle<T>(s: Set<T>, v: T): Set<T> { const n = new Set(s); if (n.has(v)) n.delete(v); else n.add(v); return n; }

function WatchPanel({ repos, watches, removed, stats, trees, loadTree, onAdd, onRemove }: {
  repos: Repo[]; watches: Watch[]; removed: Watch[]; trees: Record<string, TreeState>;
  stats: (w: Watch) => { newC: number; newBot: number; newPr: number; head?: Commit };
  loadTree: (repo: string) => void; onAdd: (repo: string, branch: string) => void; onRemove: (id: number) => void;
}) {
  const [repo, setRepo] = useState("");
  const [branch, setBranch] = useState("");
  // ブランチの候補はブランチの木の保存分から出す（無ければ裏で取り直して、届いたら出す）
  const branches = repo ? [...(trees[repo]?.data?.branches ?? [])].sort((a, b) => (a.date < b.date ? 1 : -1)) : [];
  const busy = !!repo && !branches.length && !trees[repo]?.error;
  const pickRepo = (r: string) => { setRepo(r); setBranch(""); if (r) loadTree(r); };
  return (
    <section>
      <h2>ウォッチ中のブランチ</h2>
      {watches.length === 0 && <p className="muted small">まだありません</p>}
      {watches.map((w) => {
        const s = stats(w);
        return (
          <div key={w.id} className="watch">
            <div><RepoTag repo={w.repo} /> <code>{w.branch}</code> {s.head && <CiBadge s={s.head.ci_state} />}
              <button className="x" onClick={() => onRemove(w.id)} title="ウォッチから外す">×</button></div>
            <div className={`small ${s.newC + s.newPr ? "hot" : "muted"}`}>
              前回見たあと：{s.newC} コミット{s.newBot ? `（🤖 ${s.newBot}）` : ""}・PR {s.newPr} 件
            </div>
          </div>
        );
      })}
      <div className="add">
        <select value={repo} onChange={(e) => pickRepo(e.target.value)}>
          <option value="">リポジトリ</option>{repos.map((r) => <option key={r.name}>{r.name}</option>)}
        </select>
        <select value={branch} onChange={(e) => setBranch(e.target.value)} disabled={!branches.length}>
          <option value="">{busy ? "読み込み中…" : "ブランチ"}</option>
          {branches.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
        </select>
        <button disabled={!repo || !branch} onClick={() => { onAdd(repo, branch); setBranch(""); }}>ウォッチ</button>
      </div>
      {removed.length > 0 && (
        <details className="small muted"><summary>自動・手動で外したもの</summary>
          {removed.map((w) => <div key={w.id}><RepoTag repo={w.repo} /> <code>{w.branch}</code>：{w.removed_reason}（{w.removed_at && fmt(w.removed_at)}）</div>)}
        </details>
      )}
    </section>
  );
}

function RepoPanel({ repos, onAdd, onRemove }: { repos: Repo[]; onAdd: (name: string) => Promise<string>; onRemove: (name: string) => void }) {
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  const add = async () => {
    setErr("");
    try { const e = await onAdd(name); if (e) setErr(e); else setName(""); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };
  return (
    <section>
      <details>
        <summary><h2 style={{ display: "inline" }}>対象のリポジトリ（{repos.length}）</h2></summary>
        {repos.map((r) => <div key={r.name} className="small">{r.name} <button className="x" onClick={() => { if (confirm(`${r.name} を外しますか`)) onRemove(r.name); }}>×</button></div>)}
        <div className="add">
          <input placeholder="owner/name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
          <button onClick={add} disabled={!name}>追加</button>
        </div>
        {err && <div className="err small">{err}</div>}
      </details>
    </section>
  );
}

// ---------- ブランチの木（右側のペイン） ----------
type TBranch = { name: string; oid: string; date: string; ci: string | null };
type TPr = { number: number; title: string; url: string; head: string; base: string; state: "OPEN" | "MERGED"; draft?: boolean; ci?: string | null; merged_at?: string | null; claude?: string | null };
type TreeState = {
  data?: { default: string; default_oid: string; branches: TBranch[]; prs: TPr[] } | null; fetched_at?: string | null;
  compare?: Record<string, { ahead: number; behind: number }>; refreshing?: boolean; error?: string | null;
  shown_ms?: number; ms?: number | null; requests?: number | null;
};
type TNode = { name: string; branch?: TBranch; open?: TPr; merged?: TPr; children: TNode[]; mergedLeaves: TPr[]; stale: boolean };

const TREE_STALE_DAYS = 30;

/** 幹の並びのどこに当たるか（当たらなければ -1）。* は前方一致 */
function levelOf(order: string[], name: string): number {
  return order.findIndex((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));
}

/**
 * 親子の決め方：
 * 1. 幹の並び（設定。例 main ← release/* ← develop）に入るブランチは、一つ上の段で一番新しいブランチの子にする（その段が無ければさらに上）
 * 2. それ以外は PR の base ← head。PR の無いブランチは既定のブランチの下。消えたブランチのマージは「マージ済み」の葉にする
 * 根は既定のブランチから親をたどった先（既定のブランチが develop でも main が根になる）
 */
function buildTree(data: NonNullable<TreeState["data"]>, order: string[]): TNode | null {
  if (!data.branches || !data.default) return null;
  const def = data.default;
  const nodes = new Map<string, TNode>();
  const now = Date.now();
  const staleLine = now - TREE_STALE_DAYS * 86_400_000;
  for (const b of data.branches) nodes.set(b.name, { name: b.name, branch: b, children: [], mergedLeaves: [], stale: Date.parse(b.date) < staleLine });
  if (!nodes.has(def)) nodes.set(def, { name: def, children: [], mergedLeaves: [], stale: false });
  const prs = data.prs ?? [];
  // 段ごとに一番新しいブランチ
  const newestAt = new Map<number, string>();
  for (const n of nodes.values()) {
    const lv = levelOf(order, n.name);
    if (lv < 0) continue;
    const cur = newestAt.get(lv);
    if (!cur || (nodes.get(cur)!.branch?.date ?? "") < (n.branch?.date ?? "")) newestAt.set(lv, n.name);
  }
  const parent = new Map<string, string>();
  for (const n of nodes.values()) {
    // 既定のブランチを元にした PR（main → develop の戻しなど）は既定のブランチの印にしない
    n.open = n.name === def ? undefined : prs.find((p) => p.state === "OPEN" && p.head === n.name);
    n.merged = n.name === def ? undefined : prs.filter((p) => p.state === "MERGED" && p.head === n.name).sort((a, b) => (a.merged_at! < b.merged_at! ? 1 : -1))[0];
    if (n.open) n.stale = false;
    const lv = levelOf(order, n.name);
    if (lv >= 0) {
      let up: string | undefined;
      for (let j = lv - 1; j >= 0 && !up; j--) up = newestAt.get(j);
      // 段ごとの一番新しいブランチは、古くても畳まない
      if (newestAt.get(lv) === n.name) n.stale = false;
      if (up && up !== n.name) { parent.set(n.name, up); continue; }
      if (lv === 0 || n.name === def) { if (n.name !== def) parent.set(n.name, def); continue; }
    }
    if (n.name === def) continue;
    const base = n.open?.base ?? n.merged?.base;
    parent.set(n.name, base && nodes.has(base) && base !== n.name ? base : def);
  }
  // 輪になっていたら（main → develop の戻しなど）既定のブランチの下に戻す
  for (const name of [...parent.keys()]) {
    const seen = new Set([name]);
    let cur = parent.get(name);
    while (cur) {
      if (seen.has(cur)) { if (name === def) parent.delete(name); else parent.set(name, def); break; }
      seen.add(cur); cur = parent.get(cur);
    }
  }
  for (const [name, p] of parent) nodes.get(p)!.children.push(nodes.get(name)!);
  for (const p of prs) {
    if (p.state !== "MERGED" || nodes.has(p.head)) continue;
    (nodes.get(p.base) ?? nodes.get(def)!).mergedLeaves.push(p);
  }
  for (const n of nodes.values()) {
    // 幹は段の順、それ以外は新しい順
    n.children.sort((a, b) => {
      const la = levelOf(order, a.name), lb = levelOf(order, b.name);
      if ((la >= 0) !== (lb >= 0)) return la >= 0 ? -1 : 1;
      return (a.branch?.date ?? "") < (b.branch?.date ?? "") ? 1 : -1;
    });
    n.mergedLeaves.sort((a, b) => (a.merged_at! < b.merged_at! ? 1 : -1));
  }
  let root = def;
  for (let guard = 0; parent.has(root) && guard < 50; guard++) root = parent.get(root)!;
  return nodes.get(root)!;
}

function RepoPane({ repo, tree, items, watches, order, onRefresh, onWatch }: {
  repo: string; tree?: TreeState; items: Map<string, Item>; watches: Watch[]; order: string[];
  onRefresh: () => void; onWatch: (repo: string, branch: string) => void;
}) {
  const data = tree?.data;
  const root = useMemo(() => (data ? buildTree(data, order) : null), [data, order]);
  const watched = new Set(watches.filter((w) => w.repo === repo).map((w) => w.branch));
  const claudeOf = (n: number) => [...items.values()].find((i) => i.repo === repo && i.number === n)?.claude ?? null;
  const ctx = { repo, compare: tree?.compare ?? {}, watched, onWatch, claudeOf, def: data?.default ?? "" };
  return (
    <section className="repo-pane">
      <h2><RepoTag repo={repo} onClick={() => {}} /> <a href={`https://github.com/${repo}`} target="_blank" rel="noopener noreferrer">{repo} ↗</a></h2>
      <div className="muted small pane-meta">
        {tree?.fetched_at ? `取得 ${ago(tree.fetched_at)}` : "未取得"}
        {tree?.refreshing ? "・取り直し中…" : ""}
        {tree?.shown_ms != null ? `・表示 ${tree.shown_ms} ms` : ""}
        {tree?.ms != null && !tree.refreshing ? `・取り直し ${(tree.ms / 1000).toFixed(1)} 秒 ${tree.requests} リクエスト` : ""}
        <button className="ghost" onClick={onRefresh} disabled={tree?.refreshing}>⟳</button>
      </div>
      {tree?.error && <div className="warn small">{tree.error}</div>}
      {!root ? <p className="muted small">{tree?.refreshing || !tree ? "読み込み中…" : "ブランチを取れていません"}</p> : (
        <>
          <p className="muted small">↑ 既定のブランチ（{data!.default}）より進んでいるコミット数　↓ 遅れているコミット数</p>
          <ul className="tree root"><TreeNode n={root} ctx={ctx} /></ul>
        </>
      )}
    </section>
  );
}

type TreeCtx = { repo: string; compare: Record<string, { ahead: number; behind: number }>; watched: Set<string>; onWatch: (repo: string, branch: string) => void; claudeOf: (n: number) => string | null; def: string };

function TreeNode({ n, ctx }: { n: TNode; ctx: TreeCtx }) {
  const [showStale, setShowStale] = useState(false);
  const [showMerged, setShowMerged] = useState(false);
  const live = n.children.filter((c) => !c.stale);
  const stale = n.children.filter((c) => c.stale);
  const merged = showMerged ? n.mergedLeaves : n.mergedLeaves.slice(0, 3);
  const cmp = ctx.compare[n.name];
  const pr = n.open;
  return (
    <li className={n.stale ? "stale" : ""}>
      <div className="tnode">
        <a className="bname" href={`https://github.com/${ctx.repo}/tree/${encodeURI(n.name)}`} target="_blank" rel="noopener noreferrer"><code>{n.name}</code></a>
        {n.branch?.date && <span className="muted small">{ago(n.branch.date)}</span>}
        {cmp && n.name !== ctx.def && <span className="ab small" title={`既定のブランチより ${cmp.ahead} 進み、${cmp.behind} 遅れ`}>↑{cmp.ahead} ↓{cmp.behind}</span>}
        {pr && (
          <a className="tpr small" href={pr.url} target="_blank" rel="noopener noreferrer" title={pr.title}>
            <Glyph icon={pr.draft ? "draft" : "pr"} /> #{pr.number} → {pr.base}{pr.draft ? "・draft" : ""} <CiBadge s={pr.ci ?? null} /><Bot why={pr.claude ?? ctx.claudeOf(pr.number)} />
          </a>
        )}
        {!pr && n.merged && (
          <a className="tmerged small" href={n.merged.url} target="_blank" rel="noopener noreferrer" title={n.merged.title}>✓ #{n.merged.number} マージ済み {fmt(n.merged.merged_at!)}</a>
        )}
        <span className="grow" />
        {ctx.watched.has(n.name)
          ? <span className="muted small">ウォッチ中</span>
          : <button className="ghost small watch-btn" onClick={() => ctx.onWatch(ctx.repo, n.name)} title="このブランチをウォッチする">＋ウォッチ</button>}
      </div>
      {(live.length > 0 || stale.length > 0 || n.mergedLeaves.length > 0) && (
        <ul className="tree">
          {live.map((c) => <TreeNode key={c.name} n={c} ctx={ctx} />)}
          {merged.map((p) => (
            <li key={`m${p.number}`} className="mleaf">
              <a className="tmerged small" href={p.url} target="_blank" rel="noopener noreferrer" title={p.title}>
                ✓ <code>{p.head}</code> #{p.number} マージ済み {fmt(p.merged_at!)}<Bot why={p.claude ?? ctx.claudeOf(p.number)} />
              </a>
            </li>
          ))}
          {n.mergedLeaves.length > 3 && (
            <li className="mleaf"><button className="ghost small" onClick={() => setShowMerged(!showMerged)}>{showMerged ? "マージ済みを減らす" : `ほかのマージ済み ${n.mergedLeaves.length - 3} 件`}</button></li>
          )}
          {stale.length > 0 && (showStale
            ? stale.map((c) => <TreeNode key={c.name} n={c} ctx={ctx} />)
            : <li className="stale"><button className="ghost small" onClick={() => setShowStale(true)}>{TREE_STALE_DAYS} 日以上動きのないブランチ {stale.length} 本</button></li>)}
        </ul>
      )}
    </li>
  );
}
