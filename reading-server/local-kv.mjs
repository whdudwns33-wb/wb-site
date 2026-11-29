/* 맥 앱 서버용 KV — Cloudflare KV(env.DB)와 같은 모양(get·put·delete·list)을 SQLite 파일 하나로 낸다.
   왜: 워커의 저장소 어댑터(haruStore 등)를 그대로 재사용하고, KV 에서 옮길 때 키를 손대지 않고 복사하기 위해서다. */
import { DatabaseSync } from 'node:sqlite';

export function createLocalKv(file, now = () => Date.now()) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER NOT NULL DEFAULT 0)');
  const live = 'exp=0 OR exp>?';
  return {
    db,
    async get(k, type) {
      const row = db.prepare('SELECT v FROM kv WHERE k=? AND (' + live + ')').get(String(k), now());
      if (!row) return null;
      return type === 'json' ? JSON.parse(row.v) : row.v;
    },
    async put(k, v, opt) {
      const ttl = opt && opt.expirationTtl ? Number(opt.expirationTtl) : 0;
      db.prepare('INSERT INTO kv(k,v,exp) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, exp=excluded.exp')
        .run(String(k), String(v), ttl > 0 ? now() + ttl * 1000 : 0);
    },
    async delete(k) { db.prepare('DELETE FROM kv WHERE k=?').run(String(k)); },
    /* 한 번에 전부 돌려준다(list_complete) — 앱 하나 몫이라 KV 의 1000개 쪽나눔이 필요 없다.
       접두 비교는 LIKE 대신 substr 로 — 키에 % · _ 가 들어도 어긋나지 않게. */
    async list(opt) {
      const prefix = String((opt && opt.prefix) || '');
      db.prepare('DELETE FROM kv WHERE exp>0 AND exp<=?').run(now());
      // SQLite substr 은 글자(코드 포인트) 단위 — JS .length(UTF-16) 가 아니라 [...prefix].length 로 맞춘다
      const rows = db.prepare('SELECT k FROM kv WHERE substr(k,1,?)=? ORDER BY k').all([...prefix].length, prefix);
      return { keys: rows.map(r => ({ name: r.k })), list_complete: true };
    },
    close() { db.close(); },
  };
}
