import type { Env, Statement } from "./types";

// Persist progress before processing so a poison record or interrupted run cannot
// monopolize subsequent cron passes. Each lane wraps independently, without OFFSET.
export async function maintenanceBatch<T>(
  env: Env,
  lane: string,
  query: (afterId: string) => Statement,
  key: (item: T) => string,
): Promise<T[]> {
  const progress = await env.DB.prepare("SELECT after_id FROM maintenance_progress WHERE lane=?")
    .bind(lane)
    .first<{ after_id: string }>();
  const cursor = progress?.after_id ?? "";
  let page = (await query(cursor).all<T>()).results;
  if (!page.length && cursor) page = (await query("").all<T>()).results;
  await env.DB.prepare(
    "INSERT INTO maintenance_progress(lane,after_id) VALUES(?,?) ON CONFLICT(lane) DO UPDATE SET after_id=excluded.after_id",
  )
    .bind(lane, page.length ? key(page[page.length - 1]!) : "")
    .run();
  return page;
}
