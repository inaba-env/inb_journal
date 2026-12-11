import { timingSafeEqual } from "node:crypto";
import { after, type NextRequest, NextResponse } from "next/server";
import { sync, type SyncKind } from "@/lib/gh/sync";
import { refreshTree } from "@/lib/gh/tree";

// /github の取り込みの入口。pg_cron（2 分おき）と画面の「更新」などが、DB の gh_kick から pg_net で呼ぶ。
// 合言葉（GH_SYNC_SECRET。DB 側は Vault の gh_sync_secret）が合うときだけ動く。ログインの判定（proxy）は通さない
export const maxDuration = 60;

function authorized(request: NextRequest): boolean {
  const expected = process.env.GH_SYNC_SECRET;
  const got = request.headers.get("x-gh-sync-secret");
  if (!expected || !got) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: NextRequest) {
  if (!authorized(request)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const body = (await request.json().catch(() => ({}))) as { kind?: string; repo?: string };
  const work =
    body.kind === "tree" && typeof body.repo === "string"
      ? refreshTree(body.repo).then(() => ({ tree: body.repo }))
      : ["auto", "manual", "older"].includes(body.kind ?? "")
        ? sync(body.kind as SyncKind)
        : null;
  if (!work) return NextResponse.json({ error: "bad kind" }, { status: 400 });
  // ?wait=1 なら終わるまで待って結果を返す（手で試すとき用）。ふだんはすぐ返し、取り込みは返したあとに続ける
  if (request.nextUrl.searchParams.get("wait") === "1") return NextResponse.json(await work);
  after(() => work.then((r) => console.log("[gh-sync]", JSON.stringify(r))).catch((e) => console.error("[gh-sync]", e)));
  return NextResponse.json({ ok: true }, { status: 202 });
}
