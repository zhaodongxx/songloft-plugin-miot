import ts from "typescript";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
function load(path, deps = {}) {
  const source = readFileSync(
    new URL("../src/" + path, import.meta.url),
    "utf8",
  );
  const out = ts.transpile(source, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
  });
  const exports = {};
  Function("exports", "require", out)(exports, (x) => deps[x]);
  return exports;
}
const { decide, defaults } = load("voicecmd/family_rules.ts", {
  "../sleep_timer": load("sleep_timer/index.ts"),
});
const context = {
  policy: defaults,
  playing: false,
  paused: false,
  chatting: false,
  session: false,
  chat: true,
  music: true,
  rules: async () => [
    {
      keywords: ["听小熊故事"],
      enabled: true,
      actions: [{ type: "play_playlist", value: "海尼曼" }],
    },
  ],
  playlists: async () => [{ id: 10, name: "海尼曼", song_count: 9 }],
  songs: async () => [{ type: "local", title: "星星", id: 8 }],
};
for (const [q, r, extra = {}] of [
  ["关机", "music", { playing: true }],
  ["小爱同学，请停止播放", "music", { session: true }],
  ["停止", "music", { chatting: true }],
  ["我不听了", "music"],
  ["停止扫地机器人", "native", { playing: true }],
  ["帮我关掉音乐", "music"],
  ["小智", "enter"],
  ["小智几点了", "native"],
  ["小智明天天气怎么样", "native"],
  ["放星星", "music"],
  ["给我放一下星星", "music"],
  ["小爱同学，星星", "music", { lookup: async () => [8] }],
  ["放绘本", "music", { lookup: async () => [8, 9] }],
  ["我要听不存在", "native", { lookup: async () => [] }],
  ["打开客厅灯", "native"],
  ["今天天气怎么样", "native"],
  ["空调调到26度", "native", { session: true }],
  ["提醒我明天开会", "native", { session: true }],
  ["暂停扫地机器人", "native", { playing: true }],
  ["为什么电视不能播放音乐", "native"],
  ["播放新闻", "native"],
  ["播放星星", "music"],
  ["播放海尼曼第五集", "music"],
  ["继续听海尼曼", "music"],
  ["播放海尼曼第十集", "native"],
  ["播放本地音乐不存在", "missing"],
  ["播放海尼曼", "native", { policy: { ...defaults, mode: "native" } }],
  ["听小熊故事", "music"],
  ["我不想听小熊故事", "native"],
  ["小智，为什么天是蓝的", "ai"],
  ["小智，播放海尼曼", "ai"],
  ["小智打开灯", "native"],
  ["请问明天怎么样", "native"],
  ["讲个故事", "ai", { session: true }],
  ["今天星期几", "native", { session: true }],
  ["下一集", "native"],
  ["下一集", "music", { playing: true }],
  ["半小时后停止播放", "music", { playing: true }],
  ["再听两集就停止播放", "music", { playing: true }],
  ["继续播放", "music", { paused: true }],
  ["进入小智聊天模式", "enter"],
  ["退出对话", "exit", { session: true }],
  ["小智问个问题", "native", { policy: { ...defaults, mode: "music" } }],
  ["你好", "ai", { policy: { ...defaults, mode: "all" } }],
])
  test(q + " " + r, async () =>
    assert.equal((await decide(q, { ...context, ...extra })).route, r),
  );

test("hard stop cancels resume, timer, chat and directly stops the speaker with or without a queue", async () => {
  const calls = [];
  const { installFamily } = load("voicecmd/family.ts", {
    "@songloft/plugin-sdk": { jsonResponse: (v) => v },
    "../player/manager": { normalizePlayMode: (x) => x || "order" },
    "../handlers/chat": {
      chatBody: (v) => v,
      validateChatTarget: async () => ({ account: "a", device: "d" }),
    },
    "../handlers/playlist": {
      updateDeviceStatusCache: () => {},
      getOrFetchDeviceStatus: async (a, d, fetcher) => fetcher(),
    },
    "../conversation/query": { traceConversation: () => {} },
    "./family_state": load("voicecmd/family_state.ts"),
    "./family_rules": load("voicecmd/family_rules.ts", {
      "../sleep_timer": load("sleep_timer/index.ts"),
    }),
  });
  const old = globalThis.songloft,
    oldFetch = globalThis.fetch;
  const storage = new Map();
  globalThis.songloft = {
    storage: {
      get: async (k) => storage.get(k),
      set: async (k, v) => storage.set(k, v),
    },
    log: { info: () => {} },
  };
  globalThis.fetch = async () => {
    throw Error("no network");
  };
  let post,
    queue,
    code = 3;
  const dispatcher = { beginControl: () => () => true };
  const close = installFamily(
    { post: (path, f) => (post = f) },
    dispatcher,
    {
      getConfig: async () => ({ voice_command_enabled: true }),
      getChatConfig: async () => ({ enabled: true }),
      getCustomVoiceCommands: async () => [],
    },
    {
      cancelPendingResume: () => calls.push("cancel"),
      cancelSleepTimer: () => calls.push("timer"),
    },
    {
      status: () => ({ phase: "idle" }),
      cancel: async (a, d, close, resume) => calls.push("chat:" + resume),
    },
    {
      get: () => queue,
      cancelHourlyResumes: () => calls.push("hourly"),
    },
    {
      getPlayerStatus: async () => ({
        data: {
          info: JSON.stringify({
            status: code,
            volume: 50,
            play_song_detail: { title: "测试", position: 37000 },
          }),
        },
      }),
      interruptAnswer: async () => {
        calls.push("speaker");
        return { status: "accepted" };
      },
    },
  );
  try {
    assert.equal(
      await dispatcher.family(
        { account_id: "a", device_id: "d" },
        "开灯",
        () => true,
      ),
      false,
    );
    assert.equal(
      (await post({ op: "publishProfile", profile: {} })).error,
      "family",
    );
    globalThis.songloft.playlists = { list: async () => [] };
    assert.deepEqual(await post({ op: "publishProfile", profile: demo() }), {
      saved: true,
    });
    for (const [text, route] of [
      ["播放毛毛虫", "music"],
      ["毛毛虫", "music"],
      ["播放绘本", "music"],
      ["天气怎么样", "native"],
      ["打开客厅灯", "native"],
      ["小智为什么有彩虹", "ai"],
    ]) {
      assert.equal((await post({ op: "simulate", text })).route, route, text);
    }
    assert.equal((await post({ op: "speaker" })).state, "stopped");
    code = 1;
    const live = await post({ op: "speaker" });
    assert.equal(live.title, "测试");
    assert.equal(live.state, "playing");
    assert.equal(live.position, 37);
    code = 2;
    assert.equal((await post({ op: "speaker" })).state, "paused");
    assert.equal((await post({ op: "halt" })).ok, true);
    assert.deepEqual(calls.splice(0), [
      "cancel",
      "hourly",
      "timer",
      "chat:false",
      "speaker",
    ]);
    queue = {
      getStatus: () => ({ state: "playing" }),
      stop: async (push, guard, accept, monitor) =>
        calls.push("poll:" + monitor),
    };
    await dispatcher.family(
      { account_id: "a", device_id: "d" },
      "关机",
      () => true,
    );
    assert.deepEqual(calls, [
      "cancel",
      "hourly",
      "timer",
      "chat:false",
      "poll:false",
      "speaker",
    ]);
    globalThis.songloft.songs = {
      getById: async (id) => ({ id, type: "local" }),
    };
    let sent;
    Object.assign(queue, {
      setAnnounceOnSongChange: () => {},
      playWithSongs: async (songs, index, mode, label) => {
        sent = [songs.map((s) => s.id), index, mode, label];
        return true;
      },
    });
    const pm = { getOrCreate: async () => queue };
    const reg = installFamily(
      { post: (_, f) => (post = f) },
      dispatcher,
      {},
      {},
      { status: () => ({ phase: "idle" }), cancel: async () => {} },
      pm,
      {},
    );
    try {
      assert.equal(
        (
          await post({
            op: "queue",
            ids: [4, 9, 2],
            start: 9,
            mode: "loop",
            label: "绘本",
          })
        ).count,
        3,
      );
      assert.deepEqual(sent, [[4, 9, 2], 1, "loop", "绘本"]);
      assert.ok((await post({ op: "queue", ids: [4, 9], start: 1 })).error);
    } finally {
      reg();
    }
  } finally {
    close();
    globalThis.songloft = old;
    globalThis.fetch = oldFetch;
  }
});

function demo() {
  return {
    roles: [{ name: "小智", words: ["小智"], prompt: "简短回答" }],
    turns: 3,
    limit: 512,
    tracks: [
      { id: 1, title: "饥饿的毛毛虫", aliases: "毛毛虫", tags: "绘本" },
      { id: 2, title: "月亮", tags: "绘本" },
    ],
    offset: 480,
    prices: [1, 1, 1],
    budget: 0.01,
    stop: true,
    spent: 0,
    month: "",
    offpeak: false,
  };
}
test("reload profile, offline budget, event replay and detachment", async () => {
  const { runtime, lookup } = load("voicecmd/family_state.ts");
  const store = new Map(),
    prev = globalThis.songloft;
  globalThis.songloft = {
    storage: {
      get: async (k) => store.get(k),
      set: async (k, v) => store.set(k, v),
    },
  };
  try {
    const a = runtime();
    await a.publish(demo());
    await a.record("usage", {
      usage: { prompt_tokens: 20000, completion_tokens: 5 },
    });
    const b = runtime(),
      s = await b.setup();
    assert.equal(s.blocked, true);
    assert.deepEqual(lookup(s, "毛毛虫", true), [1]);
    assert.deepEqual(lookup(s, "标签绘本", false), [1, 2]);
    assert.deepEqual(lookup(s, "未知", false), []);
    const first = (await b.pull()).events[0];
    assert.equal((await b.pull()).events[0].key, first.key);
    assert.deepEqual((await b.pull(first.key)).events, []);
    await b.publish(null);
    assert.equal(await runtime().profile(), null);
  } finally {
    globalThis.songloft = prev;
  }
});
