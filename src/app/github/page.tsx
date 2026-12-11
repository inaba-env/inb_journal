import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { resolveViewer } from "@/lib/access";
import { Catchup, CatchupLoading } from "./catchup";
import "./catchup.css";

export const metadata: Metadata = { title: "GitHub | inb_journal" };

// 本人だけが見られる。GitHub の Issue・PR・ウォッチ中のブランチの動きを日付ごとのタイムラインで出す。
// 開いたときは Supabase に貯めた分（gh_state）を 1 回読むだけで、GitHub には問い合わせない。
// 新しい分は pg_cron が 2 分おきに裏で取り込み、画面は gh_changes で増えた行だけを読み直して足す
export default function GithubRoute() {
  return (
    // 待つ間の表示も同じファイルの部品にして、画面の JS をデータより先に読み込ませる
    <Suspense fallback={<CatchupLoading />}>
      <GithubPage />
    </Suspense>
  );
}

async function GithubPage() {
  await connection();
  const viewer = await resolveViewer(await headers());
  if (viewer.kind !== "owner") redirect("/login");
  const state = await loadState();
  return <Catchup initialJson={state} />;
}

// 1,500 件ほどあるので、サーバーでは JSON を読み解かずに文字のまま画面へ渡す（解くのは画面の側で 1 回だけ）
async function loadState(): Promise<string> {
  const key = process.env.SUPABASE_SECRET_KEY!;
  const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/rpc/gh_state`, {
    method: "POST",
    headers: { apikey: key, "Content-Type": "application/json" },
    body: "{}",
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`gh_state: ${res.status} ${await res.text()}`);
  return res.text();
}
