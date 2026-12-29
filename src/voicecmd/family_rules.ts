import type { VoiceCommand, CustomVoiceAction } from "../types";
import { chineseToNumber, parseCustomSleepTimer } from "../sleep_timer";
export interface Policy {
  mode: "native" | "music" | "family" | "all";
  triggers: string[];
  fuzzy: boolean;
  record: boolean;
}
export const defaults: Policy = {
  mode: "family",
  triggers: ["小智"],
  fuzzy: false,
  record: false,
};
export type Decision = {
  route: "native" | "music" | "ai" | "exit" | "enter" | "missing";
  reason: string;
  question?: string;
  actions?: CustomVoiceAction[];
  resume?: boolean;
  miss?: string;
};
export interface Context {
  policy: Policy;
  playing: boolean;
  paused: boolean;
  chatting: boolean;
  session: boolean;
  chat: boolean;
  music: boolean;
  lookup?: (name: string, bare: boolean) => Promise<number[]>;
  rules: () => Promise<VoiceCommand[]>;
  playlists: () => Promise<
    { id: number; name: string; song_count?: number; type?: string }[]
  >;
  songs: (
    q: string,
  ) => Promise<{ id: number; title: string; artist?: string; type?: string }[]>;
}
const clean = (q: string) =>
  q.toLowerCase().replace(/[\s，,。！!？?：:、《》]/g, "");
const native = (reason: string, resume = true): Decision => ({
  route: "native",
  reason,
  resume,
});
const music = (reason: string, actions: CustomVoiceAction[]): Decision => ({
  route: "music",
  reason,
  actions,
});
function fuzzy(text: string, word: string) {
  if (word.length < 5 || text.length !== word.length + 1) return false;
  for (let i = 1; i < text.length - 1; i++)
    if (text.slice(0, i) + text.slice(i + 1) === word) return true;
  return false;
}
export function stopIntent(text: string) {
  return /^(?:请|帮我|给我|麻烦你)?(?:关机|关掉音箱|关闭音箱|关掉音乐|关闭音乐|关掉播放|停止(?:播放|放歌|音乐|播歌|唱歌|讲故事|播放音乐)?|停|停下|停下来|别放了?|别再放了?|不要再?放(?:歌|音乐)?了?|不用放了|不放了|不听了|我不想听了|我不听了|别播了|不要播了|停止一切播放|结束播放)(?:吧|啊|啦)?$/.test(
    clean(text).replace(/^(?:小米)?小爱同学/, ""),
  );
}
export async function decide(raw: string, c: Context): Promise<Decision> {
  const p = c.policy;
  const q = clean(raw).replace(/^小爱同学/, "");
  if (!q || p.mode === "native") return native("仅小米原生", false);
  if (stopIntent(raw)) return music("停止音箱并取消续播", [{ type: "stop" }]);
  const ai = p.mode !== "music" && c.chat;
  if (
    /^(停止回答|退出对话|结束对话|退出小智聊天模式|退出聊天模式)$/.test(q) &&
    (c.chatting || c.session)
  )
    return { route: "exit", reason: "结束本轮对话" };
  if (c.chatting && /^(暂停|停一下)$/.test(q))
    return { route: "exit", reason: "停止当前回答", resume: false };
  const trigger = p.triggers
    .map(clean)
    .sort((a, b) => b.length - a.length)
    .find((t) => t && q.startsWith(t));
  const body = trigger ? q.slice(trigger.length) : q;
  if (
    /(?:打开|开启|关掉|关上|关闭|调高|调低|调到|调成|调节|设置|启动|暂停|停止|关|开|扫地|拉上|拉开).*(?:灯|窗帘|窗户|空调|插座|电视|风扇|电扇|加湿器|扫地|机器人|地暖|净化器|门锁|热水器|蓝牙|摄像头|投影|电源|家居|场景)|(?:空调|电视|灯光|窗帘|音量|声音|亮度|蓝牙|扫地机器人).*(?:调|开|关|暂停|大|小|停)|闹钟|提醒我|倒计时|叫我起床|我要睡觉了|我回来了|我出门了|关灯|开灯/.test(
      body,
    )
  )
    return native("家居、设备或提醒交给小米", !/蓝牙|电视|投影/.test(body));
  if (
    ai &&
    (/^进入小智聊天模式$/.test(q) || (trigger && body === "进入聊天模式"))
  )
    return { route: "enter", reason: "主动聊天三分钟" };
  if (
    /天气|几点|星期几|周几|几号|几月几|现在时间|当前时间|气温|带伞|今天.*(下雨|下雪)|明天.*(下雨|下雪)|音量|大声点|小声点|定个闹/.test(
      body,
    ) &&
    !/^(为什么|什么是)/.test(body)
  )
    return native("小米原生查询或控制");
  if (trigger && !body && ai)
    return { route: "enter", reason: "唤醒 " + trigger };
  if (trigger)
    return ai && body
      ? {
          route: "ai",
          reason: "专属触发词 " + trigger,
          question: raw
            .trim()
            .replace(/^小爱同学[，,\s]*/, "")
            .replace(new RegExp("^" + trigger, "i"), "")
            .replace(/^[，,：:\s]+/, ""),
        }
      : native("当前模式不接管问答");
  if (
    /^(别|不要|不用|不想|我不|请别|请不要|取消播放)|^(怎么|为什么|如何|能不能|什么是).*(播放|暂停|停止|听歌)/.test(
      q,
    )
  )
    return native("否定或讨论，不执行操作");
  if (
    /天气|下雨|下雪|气温|几点|星期几|几月几|几号|周几|时间|温度|带伞|冷不冷/.test(
      q,
    ) &&
    !/^播放(?:家庭曲库|本地)/.test(q) &&
    p.mode !== "all"
  )
    return native("天气、时间与环境由小米回答");
  if (c.music) {
    const rules = (await c.rules()).filter(
      (r) => r.enabled && r.actions?.length,
    );
    const exact = rules.filter((r) => r.keywords.some((w) => clean(w) === q));
    const hits = exact.length
      ? exact
      : p.fuzzy
        ? rules.filter((r) => r.keywords.some((w) => fuzzy(q, clean(w))))
        : [];
    if (hits.length > 1) return native("多条规则冲突");
    const controls: Record<string, string> = {
      暂停: "stop",
      停止: "stop",
      停止播放: "stop",
      暂停音乐: "stop",
      暂停播放: "stop",
      停一下: "stop",
      下一集: "next",
      下一首: "next",
      上一首: "previous",
      上一集: "previous",
      再听一遍: "repeat",
      重播: "repeat",
      继续播放: "resume",
      继续听: "resume",
      取消睡眠定时: "cancel_sleep_timer",
    };
    const ctl = Object.prototype.hasOwnProperty.call(controls, q)
      ? controls[q]
      : "";
    const timer = q.match(
      /^(?:再听|再播)?([一二两三四五六七八九十百零半\d]+(?:分钟|小时|集|首))(?:后|就|以后|之后)(?:就)?(?:停止播放|停播|停|停止|暂停播放)$/,
    );
    let play = q.match(
      /^(?:请|请帮我|帮我|给我)?(从家庭曲库)?(继续听|继续播放|播放|点播|我要听|我想听|想听|放一首|放一下|放个|放一段|放点|来一首|来一段|听一下|听一首|放|听|播一首|播)(本地音乐|本地|家庭曲库|歌单)?(.*)$/,
    );
    if (
      !play &&
      !hits.length &&
      !ctl &&
      !timer &&
      c.lookup &&
      q.length >= 2 &&
      q.length <= 36
    ) {
      const ids = await c.lookup(q, true);
      if (ids.length === 1)
        return music("直接点播 · " + q, [
          { type: "home_song", value: String(ids[0]) },
        ]);
      if (ids.length > 1)
        return music("分类点播 · " + q, [
          { type: "home_group", value: JSON.stringify(ids), artist: q },
        ]);
      const lists = (await c.playlists()).filter(
        (l) => l.type !== "radio" && l.song_count && clean(l.name) === q,
      );
      if (lists.length === 1)
        return music("歌单 · " + q, [
          { type: "home_list", value: String(lists[0].id), artist: "0" },
        ]);
    }
    const forced = !!(play?.[1] || (play?.[3] && play[3] !== "歌单"));
    const missing = (why: string): Decision =>
      forced && !c.lookup
        ? { route: "missing", reason: why }
        : { ...native(why, false), miss: play?.[4]?.slice(0, 60) };
    if (hits.length || (play && !ctl)) {
      let lists: Awaited<ReturnType<Context["playlists"]>> | undefined;
      const actions: CustomVoiceAction[] = [];
      let owned = c.playing;
      const plan = hits[0]?.actions ?? [{ type: "auto", value: play?.[4] }];
      for (const action of plan) {
        if (
          !["auto", "play_playlist", "play_song", "play_artist"].includes(
            action.type,
          )
        ) {
          if (
            !owned &&
            !["set_volume", "resume"].includes(action.type) &&
            !plan.some((a) => /^play_(song|playlist|artist)$/.test(a.type))
          )
            return native("没有家庭播放任务", false);
          if (action.type === "resume" && !c.paused)
            return native("没有可恢复的家庭播放", false);
          actions.push(action);
          continue;
        }
        const name = clean(action.value || "");
        if (!name) return missing("没有指定内容");
        const ep = name.match(
          /^(.+)第([零一二两三四五六七八九十百\d]+)(?:集|首)$/,
        );
        let key = ep ? ep[1] : name;
        if (ep && action.type === "auto") {
          const aliases = rules.filter((r) =>
            r.keywords.some(
              (w) =>
                clean(w) === q.slice(0, -ep[0].length) + key ||
                clean(w) === key,
            ),
          );
          if (aliases.length > 1) return missing("专辑别名不唯一");
          const bound = aliases[0]?.actions?.filter(
            (a) => a.type === "play_playlist",
          );
          if (bound?.length === 1) key = clean(bound[0].value || "");
        }
        if (action.type !== "play_song" && action.type !== "play_artist") {
          lists ??= await c.playlists();
          const matches = lists.filter(
            (l) => l.type !== "radio" && clean(l.name) === key,
          );
          if (matches.length > 1) return missing("同名歌单不唯一");
          if (matches.length) {
            const l = matches[0],
              n = ep ? Number(chineseToNumber(ep[2])) : 0;
            if (
              !l.song_count ||
              (ep && (!Number.isInteger(n) || n < 1 || n > l.song_count))
            )
              return missing("空歌单或集数超出范围");
            actions.push({
              type: "home_list",
              value: String(l.id),
              artist: String(n),
            });
            owned = true;
            continue;
          }
          if (ep || action.type === "play_playlist")
            return missing("未命中家庭歌单");
        }
        if (action.type === "auto" && c.lookup) {
          const ids = await c.lookup(name, false);
          if (ids.length) {
            actions.push(
              ids.length === 1
                ? { type: "home_song", value: String(ids[0]) }
                : {
                    type: "home_group",
                    value: JSON.stringify(ids),
                    artist: name,
                  },
            );
            owned = true;
            continue;
          }
        }
        const songs = (await c.songs(action.value || name)).filter(
          (s) =>
            s.type === "local" &&
            (action.type === "play_artist"
              ? clean(s.artist || "") === name
              : clean(s.title) === name &&
                (!action.artist ||
                  clean(s.artist || "") === clean(action.artist))),
        );
        if (action.type === "play_artist" && songs.length) {
          actions.push({
            type: "home_artist",
            value: JSON.stringify(songs.map((s) => s.id)),
            artist: action.value,
          });
          owned = true;
          continue;
        }
        if (songs.length !== 1)
          return missing(songs.length ? "同名音频不唯一" : "本地无准确匹配");
        actions.push({ type: "home_song", value: String(songs[0].id) });
        owned = true;
      }
      return music(
        hits.length
          ? (exact.length ? "自定义口令" : "容错匹配") +
              " · " +
              hits[0].keywords[0]
          : "本地内容 · " + play?.[4],
        actions,
      );
    }
    if (ctl || timer) {
      if (ctl === "resume" ? !c.paused : !c.playing)
        return native("非家庭播放或来源不明", false);
      if (timer) {
        const value = timer[1].replace("集", "首");
        if (!parseCustomSleepTimer(value)) return native("定时参数无效");
        return music("睡眠定时 " + value, [{ type: "sleep_timer", value }]);
      }
      return music("当前家庭播放 · " + q, [
        { type: q.startsWith("暂停") || q === "停一下" ? "pause" : ctl },
      ]);
    }
  }
  if (ai && (p.mode === "all" || c.session))
    return {
      route: "ai",
      question: raw,
      reason: c.session ? "主动聊天窗口" : "AI 兜底",
    };
  return native("未命中专属规则");
}
