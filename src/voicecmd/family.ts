import { jsonResponse, type Router } from "@songloft/plugin-sdk";
import { chatBody, validateChatTarget } from "../handlers/chat";
import { callHostAPI } from "../utils/http";
import type { VoiceDispatcher } from "./dispatcher";
import type { ConfigManager } from "../config/manager";
import type { VoiceEngine } from "./engine";
import type { AIChatService } from "../chat/service";
import { normalizePlayMode } from "../player/manager";
import type { PlaylistManagerMap } from "../player/manager";
import { traceConversation } from "../conversation/query";
import type { MinaService } from "../service/service";
import {
  getOrFetchDeviceStatus,
  updateDeviceStatusCache,
} from "../handlers/playlist";
import { defaults, decide, stopIntent, type Policy } from "./family_rules";

interface Role {
  name: string;
  words: string[];
  prompt: string;
}
interface Setup {
  roles: Role[];
  blocked: boolean;
  turns: number;
  limit: number;
}
async function home<T>(op: string, data: object = {}): Promise<T> {
  const key = await songloft.storage.get("home_bridge_v1");
  if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key))
    throw Error("Home not paired");
  const res = await fetch("http://127.0.0.1:58193/internal/" + op, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Home-Key": key },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw Error("Home unavailable");
  return (await res.json()) as T;
}
export function installFamily(
  router: Router,
  dispatcher: VoiceDispatcher,
  config: ConfigManager,
  music: VoiceEngine,
  chat: AIChatService,
  players: PlaylistManagerMap,
  mina: MinaService,
) {
  const sessions = new Map<string, { role: string; id: string }>();
  function persona(
    k: string,
    role: Role,
    setup: Setup,
    live: boolean,
    voice: boolean,
  ) {
    if (setup.blocked) throw Error("已达月预算，请检查使用分析");
    const prev = sessions.get(k);
    const id =
      live && prev?.role === role.name
        ? prev.id
        : Date.now() + "-" + Math.random();
    sessions.set(k, { role: role.name, id });
    if (voice) windows.set(k, Date.now() + 180000);
    return {
      name: role.name,
      prompt: role.prompt,
      conversation: id,
      turns: setup.turns,
      limit: setup.limit,
      report: (v: object) => home<void>("usage", v),
    };
  }
  const windows = new Map<string, number>();
  const history = new Map<
    string,
    {
      time: number;
      text: string;
      route: string;
      reason: string;
      result: string;
    }[]
  >();
  const key = (a: string, d: string) => "home_policy:" + JSON.stringify([a, d]);
  async function read(k: string): Promise<Policy> {
    const stored = await songloft.storage.get(k);
    return stored ? JSON.parse(stored as string) : defaults;
  }
  async function inspect(a: string, d: string, text: string, p: Policy) {
    const cfg = await config.getConfig(),
      ai = await config.getChatConfig();
    const status = players.get(a, d)?.getStatus();
    const playing = !!(status?.current_song && status.is_playing);
    const paused = !!(status?.current_song && status.state === "paused");
    const chatting = [
      "queued",
      "preparing",
      "generating",
      "speaking",
      "resuming",
    ].includes(chat.status(a, d).phase);
    const session = (windows.get(key(a, d)) || 0) > Date.now();
    const setup = await home<Setup>("setup");
    const triggers = setup.roles.flatMap((r) => r.words);
    const phrase = text
      .replace(/^小爱同学/, "")
      .replace(/[，,。！!？?：:、\s]/g, "")
      .toLowerCase();
    const word = triggers
      .filter((w) => phrase.startsWith(w.toLowerCase()))
      .sort((a, b) => b.length - a.length)[0];
    const role =
      setup.roles.find((r) =>
        word
          ? r.words.includes(word)
          : session && r.name === sessions.get(key(a, d))?.role,
      ) || (!session ? setup.roles[0] : undefined);
    const plan = await decide(text, {
      policy: { ...p, triggers, mode: p.mode === "all" ? "family" : p.mode },
      lookup: (name, bare) => home<number[]>("lookup", { name, bare }),
      playing,
      paused,
      chatting,
      session,
      chat: ai.enabled && !!role,
      music: cfg.voice_command_enabled,
      rules: () => config.getCustomVoiceCommands(),
      playlists: async () => (await songloft.playlists.list()) || [],
      songs: async (keyword) =>
        (
          await callHostAPI<{
            songs: {
              id: number;
              title: string;
              artist?: string;
              type?: string;
            }[];
          }>(
            "GET",
            "/api/v1/songs?type=local&limit=100&keyword=" +
              encodeURIComponent(keyword),
          )
        ).songs || [],
    });
    if (setup.blocked && (plan.route === "ai" || plan.route === "enter"))
      return {
        plan: { route: "native", reason: "AI 月预算已用完" } as typeof plan,
        playing,
        paused,
        chatting,
        session,
        setup,
        role,
      };
    return { plan, playing, paused, chatting, session, setup, role };
  }
  async function halt(a: string, d: string, current: () => boolean) {
    windows.delete(key(a, d));
    sessions.delete(key(a, d));
    music.cancelPendingResume(a, d);
    players.cancelHourlyResumes(d);
    music.cancelSleepTimer(a, d);
    await chat.cancel(a, d, true, false).catch(() => {});
    if (!current()) return false;
    const pm = players.get(a, d);
    const active = pm && pm.getStatus().state === "playing";
    if (pm) await pm.stop(!!active, current, false, false);
    if (!current()) return false;
    const result = await mina.interruptAnswer(a, d, current);
    if (!current()) return false;
    const ok = result.status === "accepted";
    if (ok) updateDeviceStatusCache(a, d, { state: "stopped", position: 0 });
    songloft.log.info("[HomeMusic] explicit halt: " + result.status);
    return ok;
  }
  dispatcher.family = async (msg, text, current) => {
    const a = msg.account_id,
      d = msg.device_id,
      k = key(a, d);
    const p = await read(k);
    if (!current() || p.mode === "native") return;
    if (stopIntent(text)) {
      traceConversation(msg, "停止音箱并取消续播");
      void home("route", { route: "music" }).catch(() => {});
      const done = await halt(a, d, current);
      traceConversation(msg, done ? "已下发停止" : "停止未确认");
      return;
    }
    const { plan, playing, chatting, setup, role } = await inspect(
      a,
      d,
      text,
      p,
    ).catch(() => ({
      plan: {
        route: "native",
        reason: "规则读取失败，保留原生",
      } as import("./family_rules").Decision,
      setup: undefined,
      role: undefined,
      playing: false,
      chatting: false,
    }));
    if (!current()) return;
    void home("route", { route: plan.route, miss: plan.miss }).catch(() => {});
    const record = {
      time: Date.now(),
      text: p.record ? text.slice(0, 120) : "",
      route: plan.route,
      reason: plan.reason,
      result: "已分流",
    };
    if (p.record)
      history.set(k, [record, ...(history.get(k) || [])].slice(0, 24));
    traceConversation(msg, plan.reason);
    try {
      if (plan.route === "exit") {
        windows.delete(k);
        await chat.cancel(a, d, true, plan.resume !== false);
      } else if (plan.route === "enter") {
        persona(k, role!, setup!, false, true);
        if (current())
          await music.familyNotice(
            a,
            d,
            role!.name + "在呢，想聊点什么？",
            current,
          );
      } else if (plan.route === "native") {
        if (chatting) await chat.cancel(a, d, true, false);
        if (current() && playing && plan.resume) music.resumeUnmatched(a, d);
        record.result =
          playing && plan.resume ? "保留原生，安排续播" : "未执行插件指令";
      } else if (plan.route === "ai") {
        await chat.submit(
          a,
          d,
          plan.question!,
          true,
          current,
          persona(k, role!, setup!, (windows.get(k) || 0) > Date.now(), true),
        );
        record.result = "已提交问答";
      } else {
        if (chatting) await chat.cancel(a, d, true, false);
        if (!current()) return;
        if (plan.route === "missing")
          await music.familyNotice(a, d, plan.reason, current);
        else await music.runFamily(a, d, plan.actions || [], current);
        record.result = current() ? "已下发，发声待确认" : "已取消";
        traceConversation(msg, record.result);
      }
    } catch {
      record.result = "执行失败";
      traceConversation(msg, record.result);
      songloft.log.warn("[HomeMusic] route=" + plan.route + " failed");
    }
  };
  router.post("/family", async (req) => {
    try {
      const b = chatBody(req);
      const { account: a, device: d } = await validateChatTarget(config, b);
      const k = key(a, d);
      if (b.op === "pairHome") {
        if (typeof b.key !== "string" || !/^[a-f0-9]{64}$/.test(b.key))
          throw Error("Invalid pairing key");
        if (await songloft.storage.get("home_bridge_v1") !== b.key)
          await songloft.storage.set("home_bridge_v1", b.key);
        return jsonResponse({ paired: true });
      }
      if (b.op === "queue" || b.op === "mode") {
        const ids = b.ids;
        if (b.op === "mode") {
          const pm = await players.getOrCreate(a, d);
          const mode = normalizePlayMode(b.mode);
          await pm.setPlayMode(mode);
          return jsonResponse({ mode });
        }
        if (
          !Array.isArray(ids) ||
          !ids.length ||
          ids.length > 5000 ||
          !ids.every((x) => Number.isSafeInteger(x) && x > 0) ||
          new Set(ids).size !== ids.length
        )
          throw Error("播放列表无效");
        const index = ids.indexOf(b.start);
        if (index < 0) throw Error("当前歌曲已变化");
        const live = dispatcher.beginControl(a, d);
        const songs = [];
        for (const id of ids) {
          if (!live()) throw Error("已取消播放");
          const song = await songloft.songs.getById(id);
          if (!song || song.type !== "local") throw Error("曲库已变化，请刷新");
          songs.push(song);
        }
        const pm = await players.getOrCreate(a, d);
        if (!live()) throw Error("已取消播放");
        await chat.cancel(a, d, true, false);
        if (!live()) throw Error("已取消播放");
        pm.setAnnounceOnSongChange(false);
        const ok = await pm.playWithSongs(
          songs,
          index,
          normalizePlayMode(b.mode, pm.getStatus().play_mode),
          String(b.label || "所选音频").slice(0, 80),
          "",
          live,
          false,
        );
        if (!ok) throw Error("音箱未确认播放");
        updateDeviceStatusCache(a, d, { state: "playing", position: 0 });
        return jsonResponse({ ok, count: songs.length });
      }
      if (b.op === "nowQueue") {
        const pm = players.get(a, d);
        return jsonResponse({
          index: pm?.getStatus().current_index ?? -1,
          songs: (pm?.getSongs() || []).map(s => ({id:s.id, title:s.title})),
        });
      }
      if (b.op === "speaker") {
        const raw = await getOrFetchDeviceStatus(a, d, () =>
          mina.getPlayerStatus(a, d),
        );
        const info =
          typeof raw?.data?.info === "string" ? JSON.parse(raw.data.info) : {};
        const detail = info.play_song_detail || {};
        const field = (...values: unknown[]) =>
          String(
            values.find(
              (x) => typeof x === "string" && x.trim() && !x.includes("://"),
            ) || "",
          ).slice(0, 150);
        return jsonResponse({
          code: typeof info.status === "number" ? info.status : null,
          state:
            info.status === 1
              ? "playing"
              : info.status === 2
                ? "paused"
                : info.status === 0 || info.status === 3
                  ? "stopped"
                  : "unknown",
          title: field(
            detail.title,
            detail.song_name,
            detail.audio_name,
            detail.name,
            info.song_name,
            info.title,
          ),
          artist: field(detail.artist, detail.artist_name, detail.singer),
          position: Number(detail.position || 0) / 1000,
          duration: Number(detail.duration || 0) / 1000,
          volume: typeof info.volume === "number" ? info.volume : null,
          local: players.get(a, d)?.getStatus().state || "stopped",
        });
      }
      if (
        b.op === "halt" ||
        b.op === "pauseNative" ||
        b.op === "resumeNative"
      ) {
        const live = dispatcher.beginControl(a, d);
        let ok = false;
        if (b.op === "halt") ok = await halt(a, d, live);
        else if (b.op === "pauseNative") {
          players.cancelHourlyResumes(d);
          const pm = players.get(a, d);
          if (pm?.getStatus().state === "playing")
            await pm.stop(false, live, false, false);
          if (live()) ok = await mina.pausePlay(a, d, live);
        } else ok = await mina.resumePlay(a, d, live);
        if (!ok) throw Error("未确认音箱操作，请稍后检查");
        return jsonResponse({ ok });
      }
      let p = await read(k);
      if (b.op === "ask") {
        const setup = await home<Setup>("setup");
        const role = setup.roles.find((r) => r.name === b.role);
        if (!role) throw Error("请启用角色");
        const web = "web" + k;
        const who = persona(
          web,
          role,
          setup,
          (windows.get(web) || 0) > Date.now(),
          false,
        );
        windows.set(web, Date.now() + 180000);
        return jsonResponse({
          task_id: await chat.submit(
            a,
            d,
            String(b.text || ""),
            false,
            () => true,
            who,
          ),
        });
      }
      if (b.op === "save") {
        const v = b.policy as Policy;
        if (
          !v ||
          !["native", "family", "music", "all"].includes(v.mode) ||
          !Array.isArray(v.triggers) ||
          !v.triggers.length ||
          v.triggers.length > 10 ||
          !v.triggers.every(
            (t) => typeof t === "string" && /^[a-zA-Z0-9一-龥]{2,16}$/.test(t),
          )
        )
          throw Error("请设置 2 至 16 个汉字或字母数字组成的触发词");
        p = {
          mode: v.mode,
          triggers: v.triggers,
          fuzzy: v.fuzzy === true,
          record: v.record === true,
        };
        await songloft.storage.set(k, JSON.stringify(p));
        windows.delete(k);
        dispatcher.invalidateDevice(a, d);
        if (!p.record) history.delete(k);
      }
      if (b.op === "clear") history.delete(k);
      if (b.op === "exit") windows.delete(k);
      if (b.op === "simulate") {
        const text = String(b.text || "").trim();
        if (!text || text.length > 300) throw Error("请填写 1 至 300 字");
        const { plan, playing, paused, session } = await inspect(a, d, text, p);
        return jsonResponse({
          route: plan.route,
          reason: plan.reason,
          playing,
          paused,
          session,
          steps: plan.actions?.map((s) => s.type) || [],
        });
      }
      return jsonResponse({
        policy: p,
        until: windows.get(k) || 0,
        history: history.get(k) || [],
      });
    } catch (error) {
      return jsonResponse({ error: "family", detail: String(error) }, 400);
    }
  });
  const timer = setInterval(() => {
    const samples = players.homeSamples();
    if (samples.length) void home("sample", { samples }).catch(() => {});
  }, 5000);
  return () => clearInterval(timer);
}
