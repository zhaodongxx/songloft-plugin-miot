// Songloft owns runtime state. No Home URL, credentials or network callbacks.
export interface Profile {
  roles: { name: string; words: string[]; prompt: string }[];
  turns: number;
  limit: number;
  tracks: {
    id: number;
    title: string;
    artist?: string;
    album?: string;
    genre?: string;
    tags?: string;
    aliases?: string;
  }[];
  stop: boolean;
  budget: number;
  spent: number;
  prices: number[];
  offpeak: boolean;
  month: string;
  offset: number;
}
type Event = { key: string; at: number; op: string; data: any };
type Journal = { events: Event[]; month: string; spent: number };
const PROFILE = "family.profile.2",
  JOURNAL = "family.events.2";
const clean = (s: string) =>
  s.toLowerCase().replace(/[\s，,。！!？?：:、《》]/g, "");
const words = (s?: string) => (s || "").split(/[、，,\n]/).map(clean);
export function lookup(p: Profile, query: string, bare: boolean) {
  function find(q: string) {
    const exact: number[] = [],
      groups: number[] = [],
      partial: number[] = [];
    if (!q || q.length > 100) return [];
    for (const t of p.tracks) {
      const title = clean(t.title),
        artist = clean(t.artist || "");
      if (
        [
          title,
          artist + title,
          artist + "的" + title,
          ...words(t.aliases),
        ].includes(q)
      )
        exact.push(t.id);
      if (
        [
          artist,
          artist + "的歌",
          clean(t.album || ""),
          clean(t.genre || ""),
          ...words(t.tags),
        ].includes(q)
      )
        groups.push(t.id);
      if (q.length >= 3 && title.includes(q)) partial.push(t.id);
    }
    if (exact.length) return exact.length === 1 ? exact : [];
    if (groups.length) return groups.sort((a, b) => a - b);
    return !bare && partial.length === 1 ? partial : [];
  }
  const q = clean(query),
    ids = find(q);
  return bare || ids.length
    ? ids
    : find(q.replace(/^(一首|一段|一个|我的|标签|歌手|专辑|作者)/, ""));
}
export function runtime() {
  let profile: Profile | null | undefined, journal: Journal | undefined;
  let pending = Promise.resolve(),
    lastFlush = 0;
  function serial<T>(fn: () => Promise<T>) {
    const job = pending.then(fn);
    pending = job.then(
      () => {},
      () => {},
    );
    return job;
  }
  async function read() {
    if (profile === undefined)
      profile = JSON.parse(
        String((await songloft.storage.get(PROFILE)) || "null"),
      );
    return profile || null;
  }
  async function ledger() {
    if (!journal)
      journal = JSON.parse(
        String((await songloft.storage.get(JOURNAL)) || "null"),
      ) || { events: [], month: "", spent: 0 };
    return journal!;
  }
  async function flush(j: Journal) {
    await songloft.storage.set(JOURNAL, JSON.stringify(j));
    lastFlush = Date.now();
  }
  function clock(p: Profile, j: Journal) {
    const now = new Date(Date.now() + p.offset * 60000),
      month = now.toISOString().slice(0, 7);
    if (j.month !== month) {
      j.month = month;
      j.spent = 0;
    }
    if (p.month === month) j.spent = Math.max(j.spent, p.spent);
    return now;
  }
  return {
    profile: () => serial(read),
    setup: () =>
      serial(async () => {
        const p = await read();
        if (!p) throw Error("请先启用家庭模式");
        const j = await ledger();
        clock(p, j);
        return { ...p, blocked: p.stop && j.spent >= p.budget };
      }),
    publish: (p: Profile | null) =>
      serial(async () => {
        if (
          p !== null &&
          (!p ||
            !Array.isArray(p.tracks) ||
            !Array.isArray(p.roles) ||
            !p.roles.every(
              (r) =>
                typeof r.name === "string" &&
                Array.isArray(r.words) &&
                r.words.every((w) => typeof w === "string") &&
                typeof r.prompt === "string",
            ) ||
            !p.tracks.every(
              (t) =>
                Number.isSafeInteger(t.id) &&
                typeof t.title === "string" &&
                [t.artist, t.album, t.genre, t.tags, t.aliases].every(
                  (x) => x == null || typeof x === "string",
                ),
            ) ||
            !Number.isFinite(p.offset) ||
            !Array.isArray(p.prices) ||
            p.prices.length !== 3 ||
            !p.prices.every(Number.isFinite) ||
            !Number.isFinite(p.spent) ||
            !Number.isFinite(p.budget))
        )
          throw Error("家庭配置格式错误");
        const encoded = JSON.stringify(p);
        if (encoded !== JSON.stringify(await read()))
          await songloft.storage.set(PROFILE, encoded);
        profile = p;
        return { saved: true };
      }),
    record: (op: string, data: any) =>
      serial(async () => {
        const p = await read();
        if (!p) return;
        const j = await ledger(),
          now = clock(p, j);
        if (op === "usage") {
          const u = data.usage || {},
            a = u.prompt_tokens ?? u.input_tokens,
            o = u.completion_tokens ?? u.output_tokens;
          const hit =
            u.prompt_cache_hit_tokens ??
            u.prompt_tokens_details?.cached_tokens ??
            0;
          const h = now.getUTCHours(),
            peak =
              now.getUTCDay() % 6 !== 0 &&
              ((h >= 9 && h < 12) || (h >= 14 && h < 18));
          if (
            Number.isFinite(a) &&
            Number.isFinite(o) &&
            p.prices.every(Boolean)
          ) {
            const [x, y, z] = p.prices;
            data.cost =
              (((a - hit) * x + hit * y + o * z) / 1e6) *
              (p.offpeak && !peak ? 0.5 : 1);
            j.spent += data.cost;
          }
        }
        j.events.push({
          key: Date.now() + "-" + Math.random(),
          at: Date.now(),
          op,
          data,
        });
        if (j.events.length > 720) {
          const i = j.events.findIndex((x) => x.op === "sample");
          j.events.splice(Math.max(0, i), 1);
        }
        if (op !== "sample" || Date.now() - lastFlush >= 60000) await flush(j);
      }),
    pull: (ack?: string) =>
      serial(async () => {
        const j = await ledger();
        const i = ack ? j.events.findIndex((x) => x.key === ack) : -1;
        if (i >= 0) {
          j.events.splice(0, i + 1);
          await flush(j);
        }
        return { events: j.events.slice(0, 80) };
      }),
  };
}
