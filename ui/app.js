"use strict";

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = (id) => document.getElementById(id);

const state = {
  base: "",
  account: "",
  devices: [],
  clips: [],
  next: null,
  clipsLoaded: false,
  loadingClips: false,
  filter: "",
  selected: new Set(),
  playing: null, // clip id shown in the player
  live: null, // { device, sid, player }
  askFolder: false,
};

// ---------------------------------------------------------------- helpers

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === false || v == null) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c != null && c !== false) el.append(c);
  }
  return el;
}

// `keep` marks media that never changes (a recorded clip and its thumbnail): the
// app stores it on disk and does not download it again on later runs.
const mediaUrl = (path, keep = false) =>
  `${state.base}/media?p=${encodeURIComponent(path)}${keep ? "&k=1" : ""}`;

// The camera and clip lists of the last run, shown at once while Blink is asked again.
const storeKey = (name) => `blink:${name}:${state.account}`;
function stored(name) {
  try {
    return JSON.parse(localStorage.getItem(storeKey(name)));
  } catch {
    return null;
  }
}
function store(name, value) {
  try {
    localStorage.setItem(storeKey(name), JSON.stringify(value));
  } catch {
    localStorage.removeItem(storeKey(name)); // over the storage quota: go without
  }
}
const saveClips = () => store("clips", { clips: state.clips, next: state.next });
const pad = (n) => String(n).padStart(2, "0");

async function call(cmd, args) {
  try {
    return await invoke(cmd, args);
  } catch (e) {
    const msg = String(e);
    if (msg.includes("NOT_LOGGED_IN")) {
      showLogin();
      throw new Error("Your session expired, please sign in again.");
    }
    throw new Error(msg);
  }
}

let toastTimer;
function toast(message, { error = false, actions = [], sticky = false } = {}) {
  const el = $("toast");
  el.replaceChildren(
    h("span", {}, message),
    ...actions.map((a) => h("button", { onclick: a.run }, a.label)),
  );
  el.className = error ? "error" : "";
  el.hidden = false;
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => (el.hidden = true), error ? 8000 : 6000);
}

function confirmDelete(text) {
  return new Promise((resolve) => {
    $("confirm-text").textContent = text;
    $("confirm").hidden = false;
    const done = (v) => {
      $("confirm").hidden = true;
      $("confirm-yes").onclick = $("confirm-no").onclick = null;
      resolve(v);
    };
    $("confirm-yes").onclick = () => done(true);
    $("confirm-no").onclick = () => done(false);
    $("confirm-no").focus();
  });
}

async function busy(button, fn) {
  button.disabled = true;
  button.classList.add("spin");
  try {
    return await fn();
  } catch (e) {
    toast(e.message, { error: true });
  } finally {
    button.disabled = false;
    button.classList.remove("spin");
  }
}

// ------------------------------------------------------------------ login

function showLogin() {
  closePlayer();
  closeLive();
  $("app").hidden = true;
  $("login").hidden = false;
  $("login-form").hidden = false;
  $("otp-form").hidden = true;
  $("login-error").hidden = true;
  $("password").value = "";
  $("email").focus();
}

$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = ev.target.querySelector("button");
  $("login-error").hidden = true;
  btn.disabled = true;
  btn.classList.add("spin");
  try {
    const r = await invoke("login", { email: $("email").value, password: $("password").value });
    $("password").value = "";
    if (r.otp) {
      $("otp-hint").textContent = r.phone
        ? `Blink sent a code by ${r.method || "sms"} to ${r.phone}.`
        : "Blink sent you a verification code.";
      $("login-form").hidden = true;
      $("otp-form").hidden = false;
      $("otp-error").hidden = true;
      $("otp").value = "";
      $("otp").focus();
    } else {
      await enterApp();
    }
  } catch (e) {
    $("login-error").textContent = String(e);
    $("login-error").hidden = false;
  } finally {
    btn.disabled = false;
    btn.classList.remove("spin");
  }
});

$("otp-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = ev.target.querySelector("button.primary");
  $("otp-error").hidden = true;
  btn.disabled = true;
  btn.classList.add("spin");
  try {
    await invoke("verify_otp", { code: $("otp").value });
    await enterApp();
  } catch (e) {
    $("otp-error").textContent = String(e);
    $("otp-error").hidden = false;
  } finally {
    btn.disabled = false;
    btn.classList.remove("spin");
  }
});

$("otp-back").onclick = showLogin;

// Ask for a passphrase; resolves to the string, or null when cancelled.
function askPassphrase({ title, text, action, confirm }) {
  return new Promise((resolve) => {
    $("pass-title").textContent = title;
    $("pass-text").textContent = text;
    $("pass-ok").textContent = action;
    $("pass-2-row").hidden = !confirm;
    $("pass-1").value = $("pass-2").value = "";
    $("pass-error").hidden = true;
    $("pass").hidden = false;
    $("pass-1").focus();
    const done = (v) => {
      $("pass").hidden = true;
      $("pass-1").value = $("pass-2").value = "";
      $("pass-form").onsubmit = $("pass-cancel").onclick = null;
      resolve(v);
    };
    const fail = (msg) => {
      $("pass-error").textContent = msg;
      $("pass-error").hidden = false;
    };
    $("pass-cancel").onclick = () => done(null);
    $("pass-form").onsubmit = (ev) => {
      ev.preventDefault();
      const p = $("pass-1").value;
      if (confirm && p.length < 8) return fail("Use at least 8 characters.");
      if (confirm && p !== $("pass-2").value) return fail("The two passphrases differ.");
      done(p);
    };
  });
}

$("export-session").onclick = async () => {
  const passphrase = await askPassphrase({
    title: "Export session",
    text:
      "Saves an encrypted file that signs in another PC as this same device, with no SMS code. " +
      "Anyone with the file and the passphrase gets full access to your Blink account.",
    action: "Export…",
    confirm: true,
  });
  if (passphrase == null) return;
  try {
    const r = await call("export_session", { passphrase });
    if (!r.cancelled) toast(`Session exported to ${r.path}`);
  } catch (e) {
    toast(e.message, { error: true });
  }
};

$("import-session").onclick = async () => {
  const passphrase = await askPassphrase({
    title: "Import session",
    text: "Enter the passphrase chosen at export, then pick the .blinksession file.",
    action: "Choose file…",
    confirm: false,
  });
  if (passphrase == null) return;
  try {
    const r = await invoke("import_session", { passphrase });
    if (!r.cancelled) await enterApp();
  } catch (e) {
    $("login-error").textContent = String(e);
    $("login-error").hidden = false;
  }
};

$("clear-cache").onclick = (ev) =>
  busy(ev.target, async () => {
    const bytes = await call("clear_cache");
    localStorage.removeItem(storeKey("clips"));
    localStorage.removeItem(storeKey("devices"));
    const mb = bytes / (1024 * 1024);
    toast(`Cache cleared (${mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`} freed).`);
  });

$("logout").onclick = async () => {
  await invoke("logout");
  localStorage.removeItem(storeKey("clips"));
  localStorage.removeItem(storeKey("devices"));
  state.clips = [];
  state.devices = [];
  state.clipsLoaded = false;
  state.selected.clear();
  showLogin();
};

async function enterApp() {
  const s = await invoke("session_status");
  state.base = s.media_base;
  if (!s.logged_in) return showLogin();
  state.account = s.email || "";
  $("account").textContent = state.account;
  $("login").hidden = true;
  $("app").hidden = false;
  const devices = stored("devices");
  if (Array.isArray(devices)) {
    state.devices = devices;
    renderCameras();
    renderFilter();
  }
  showView("cameras");
  loadCameras();
}

// ------------------------------------------------------------------ views

function showView(name) {
  for (const t of document.querySelectorAll(".tab")) {
    t.classList.toggle("active", t.dataset.view === name);
  }
  $("view-cameras").hidden = name !== "cameras";
  $("view-clips").hidden = name !== "clips";
  if (name === "clips" && !state.clipsLoaded) openClips();
}
for (const t of document.querySelectorAll(".tab")) t.onclick = () => showView(t.dataset.view);

// ---------------------------------------------------------------- cameras

const KIND_LABEL = { camera: "Camera", owl: "Mini", doorbell: "Doorbell" };

async function loadCameras() {
  try {
    const home = await call("get_home");
    state.devices = home.devices;
    store("devices", state.devices);
    renderCameras();
    renderFilter();
  } catch (e) {
    toast(e.message, { error: true });
  }
}

function renderCameras() {
  const root = $("cameras");
  if (!state.devices.length) {
    root.replaceChildren(h("div", { class: "empty" }, "No cameras on this account."));
    return;
  }
  root.replaceChildren(
    ...state.devices.map((d) => {
      const online = !["offline", ""].includes(d.status);
      const meta = [h("span", {}, `${KIND_LABEL[d.kind] || d.kind} · ${d.network_name}`)];
      if (d.battery) {
        meta.push(h("span", { class: d.battery === "ok" ? "" : "warn" }, `Battery ${d.battery}`));
      }
      if (d.temperature_f != null) {
        meta.push(h("span", {}, `${Math.round(((d.temperature_f - 32) * 5) / 9)} °C`));
      }
      meta.push(h("span", {}, d.armed ? "Motion on" : "Motion off"));
      const snap = h("button", { onclick: () => snapshot(d, snap) }, "New snapshot");
      return h(
        "div",
        { class: "card" },
        h(
          "div",
          { class: "thumb", title: "Watch live", onclick: () => openLive(d) },
          d.thumbnail
            ? h("img", { src: mediaUrl(d.thumbnail), alt: `${d.name} preview`, loading: "lazy" })
            : null,
          h("div", { class: "play" }, "▶"),
        ),
        h(
          "div",
          { class: "card-body" },
          h(
            "div",
            { class: "card-title" },
            h("span", { class: `dot ${online ? "ok" : "bad"}`, title: online ? "Online" : "Offline" }),
            h("span", { class: "name" }, d.name),
          ),
          h("div", { class: "meta" }, meta),
          h(
            "div",
            { class: "actions" },
            h("button", { class: "primary", onclick: () => openLive(d) }, "Live"),
            h("button", { onclick: () => showClipsFor(d) }, "Clips"),
            snap,
          ),
        ),
      );
    }),
  );
}

function snapshot(device, button) {
  return busy(button, async () => {
    await call("refresh_snapshot", { kind: device.kind, network: device.network_id, id: device.id });
    await loadCameras();
  });
}

$("cameras-refresh").onclick = (ev) => busy(ev.target, loadCameras);

function showClipsFor(device) {
  state.filter = String(device.id);
  $("clip-filter").value = state.filter;
  showView("clips");
  if (state.clipsLoaded) {
    renderClips();
    fillFiltered();
  }
}

// ------------------------------------------------------------------ clips

function renderFilter() {
  const sel = $("clip-filter");
  sel.replaceChildren(
    h("option", { value: "" }, "All cameras"),
    ...state.devices.map((d) => h("option", { value: String(d.id) }, d.name)),
  );
  sel.value = state.filter;
}

$("clip-filter").onchange = (ev) => {
  state.filter = ev.target.value;
  state.selected.clear();
  renderClips();
  fillFiltered();
};

const visibleClips = () =>
  state.filter ? state.clips.filter((c) => String(c.device_id) === state.filter) : state.clips;
const clipById = (id) => state.clips.find((c) => c.id === id);

function clipDate(c) {
  return new Date(c.created_at);
}
function clipName(c) {
  const d = clipDate(c);
  return (
    `${c.device_name || "clip"} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`
  );
}
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });

// First visit of the clips tab: show the list saved by the last run, then ask
// Blink only for what changed since.
async function openClips() {
  const saved = stored("clips");
  if (!saved || !Array.isArray(saved.clips) || !saved.clips.length) return reloadClips();
  state.clips = saved.clips;
  state.next = saved.next || null;
  state.clipsLoaded = true;
  renderClips();
  await refreshRecentClips();
  fillFiltered();
}

// Recorded clips never change, so only the top of the list can differ from the saved
// one: read pages from the newest clip down until a page holds nothing new, and keep
// the saved list for everything older than that.
async function refreshRecentClips() {
  if (state.loadingClips) return;
  state.loadingClips = true;
  renderMore();
  try {
    const known = new Set(state.clips.map((c) => c.id));
    const fresh = [];
    let key = null;
    let caughtUp = false;
    for (let page = 0; page < 20; page++) {
      const r = await call("list_clips", { paginationKey: key });
      fresh.push(...r.clips.filter((c) => c.id));
      key = r.next && r.clips.length ? r.next : null;
      caughtUp = r.clips.length > 0 && r.clips.every((c) => known.has(c.id));
      if (caughtUp || !key) break;
    }
    if (caughtUp) {
      // Inside the period just read, Blink's answer wins: a saved clip that is
      // missing from it was deleted elsewhere.
      const ids = new Set(fresh.map((c) => c.id));
      const oldest = Math.min(...fresh.map((c) => clipDate(c).getTime()));
      const older = state.clips.filter((c) => !ids.has(c.id) && clipDate(c).getTime() < oldest);
      state.clips = [...fresh, ...older];
    } else {
      state.clips = fresh;
      state.next = key;
    }
    const seen = new Set();
    state.clips = state.clips.filter((c) => !seen.has(c.id) && seen.add(c.id));
    for (const id of [...state.selected]) if (!seen.has(id)) state.selected.delete(id);
    saveClips();
    if (state.playing && !seen.has(state.playing)) closePlayer();
  } catch (e) {
    toast(`Showing the saved clip list. ${e.message}`, { error: true });
  } finally {
    state.loadingClips = false;
    renderClips();
    renderMore();
  }
}

async function reloadClips() {
  state.clips = [];
  state.next = null;
  state.selected.clear();
  state.clipsLoaded = true;
  renderClips();
  await loadMoreClips();
  fillFiltered();
}

async function loadMoreClips() {
  if (state.loadingClips) return;
  state.loadingClips = true;
  renderMore();
  try {
    const r = await call("list_clips", { paginationKey: state.next });
    const known = new Set(state.clips.map((c) => c.id));
    state.clips.push(...r.clips.filter((c) => c.id && !known.has(c.id)));
    state.next = r.next && r.clips.length ? r.next : null;
    saveClips();
    renderClips();
  } catch (e) {
    toast(e.message, { error: true });
    state.next = null;
  } finally {
    state.loadingClips = false;
    renderMore();
  }
}

// With a camera filter, keep fetching pages until there is something to show.
async function fillFiltered() {
  let guard = 0;
  while (state.filter && state.next && visibleClips().length < 24 && guard++ < 8) {
    await loadMoreClips();
  }
}

function renderMore() {
  const el = $("clips-more");
  if (state.loadingClips) {
    el.replaceChildren(h("span", { class: "spin" }, "Loading clips…"));
  } else if (state.next) {
    el.replaceChildren(h("button", { onclick: loadMoreClips }, "Load older clips"));
  } else {
    el.replaceChildren();
  }
}

function renderClips() {
  const root = $("clips");
  const clips = visibleClips();
  const groups = new Map();
  for (const c of clips) {
    const key = dayFmt.format(clipDate(c));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const nodes = [];
  for (const [day, list] of groups) {
    nodes.push(
      h("div", { class: "day" }, day),
      h("div", { class: "grid clips" }, list.map(clipCard)),
    );
  }
  if (!clips.length && !state.loadingClips) {
    nodes.push(h("div", { class: "empty" }, "No clips."));
  }
  root.replaceChildren(...nodes);
  updateSelectionUi();
}

function clipCard(c) {
  const check = h("input", {
    type: "checkbox",
    class: "check",
    checked: state.selected.has(c.id),
    title: "Select",
    onclick: (ev) => {
      ev.stopPropagation();
      if (ev.target.checked) state.selected.add(c.id);
      else state.selected.delete(c.id);
      card.classList.toggle("selected", ev.target.checked);
      updateSelectionUi();
    },
  });
  const card = h(
    "div",
    {
      class: `card clip${state.selected.has(c.id) ? " selected" : ""}${c.watched ? "" : " unwatched"}`,
      onclick: () => openPlayer(c.id),
    },
    h(
      "div",
      { class: "thumb" },
      c.thumbnail ? h("img", { src: mediaUrl(c.thumbnail, true), alt: "", loading: "lazy" }) : null,
      h("div", { class: "play" }, "▶"),
      check,
      c.seconds ? h("span", { class: "badge" }, `${c.seconds}s`) : null,
    ),
    h(
      "div",
      { class: "card-body" },
      h("span", { class: "when" }, timeFmt.format(clipDate(c))),
      h("span", { class: "muted small" }, c.device_name || ""),
    ),
  );
  return card;
}

function updateSelectionUi() {
  const n = state.selected.size;
  const shown = visibleClips().length;
  $("clips-download").disabled = n === 0;
  $("clips-delete").disabled = n === 0;
  $("clips-download").textContent = n ? `Download (${n})` : "Download";
  $("clips-delete").textContent = n ? `Delete (${n})` : "Delete";
  $("clips-select-all").textContent = n && n >= shown ? "Select none" : "Select all";
  $("clip-count").textContent = `${shown} clip${shown === 1 ? "" : "s"}${state.next ? " loaded" : ""}`;
}

$("clips-select-all").onclick = () => {
  const shown = visibleClips();
  if (state.selected.size >= shown.length && shown.length) state.selected.clear();
  else for (const c of shown) state.selected.add(c.id);
  renderClips();
};
$("clips-refresh").onclick = (ev) => busy(ev.target, reloadClips);
$("clips-download").onclick = (ev) =>
  busy(ev.target, () => downloadClips([...state.selected].map(clipById).filter(Boolean)));
$("clips-delete").onclick = () => deleteClips([...state.selected].map(clipById).filter(Boolean));

// Auto-load older clips when scrolling near the end.
$("clips").addEventListener("scroll", (ev) => {
  const el = ev.target;
  if (state.next && !state.loadingClips && el.scrollTop + el.clientHeight > el.scrollHeight - 600) {
    loadMoreClips();
  }
});

async function downloadClips(clips) {
  if (!clips.length) return;
  toast(`Downloading ${clips.length} clip${clips.length === 1 ? "" : "s"}…`, { sticky: true });
  const r = await call("download_clips", {
    items: clips.map((c) => ({ media: c.media, name: clipName(c) })),
    chooseFolder: state.askFolder,
  });
  if (r.cancelled) {
    $("toast").hidden = true;
    return;
  }
  state.askFolder = false;
  const actions = [
    { label: "Open folder", run: () => invoke("open_folder", { path: r.dir }) },
    {
      label: "Change folder",
      run: () => {
        state.askFolder = true;
        toast("The next download will ask for a folder.");
      },
    },
  ];
  if (r.failed.length) {
    toast(`Saved ${r.saved}, failed ${r.failed.length}: ${r.failed[0]}`, { error: true, actions });
  } else {
    toast(`Saved ${r.saved} clip${r.saved === 1 ? "" : "s"} to ${r.dir}`, { actions });
  }
}

listen("download-progress", (ev) => {
  const { done, total } = ev.payload;
  if (total > 1 && done < total) toast(`Downloading ${done} / ${total}…`, { sticky: true });
});

async function deleteClips(clips) {
  if (!clips.length) return false;
  const ok = await confirmDelete(
    clips.length === 1
      ? `Delete this clip (${clipName(clips[0])}) from your Blink account? This cannot be undone.`
      : `Delete ${clips.length} clips from your Blink account? This cannot be undone.`,
  );
  if (!ok) return false;
  try {
    await call("delete_clips", {
      items: clips.map((c) => ({ id: c.id, media: c.media, thumbnail: c.thumbnail })),
    });
  } catch (e) {
    toast(e.message, { error: true });
    return false;
  }
  const gone = new Set(clips.map((c) => c.id));
  state.clips = state.clips.filter((c) => !gone.has(c.id));
  for (const id of gone) state.selected.delete(id);
  saveClips();
  renderClips();
  toast(`Deleted ${clips.length} clip${clips.length === 1 ? "" : "s"}.`);
  return true;
}

// ----------------------------------------------------------------- player

function openPlayer(id) {
  const c = clipById(id);
  if (!c) return;
  state.playing = id;
  $("player-title").textContent = c.device_name || "";
  $("player-sub").textContent = `${dayFmt.format(clipDate(c))} · ${timeFmt.format(clipDate(c))}`;
  const list = visibleClips();
  const i = list.findIndex((x) => x.id === id);
  $("player-prev").disabled = i <= 0;
  $("player-next").disabled = i < 0 || i >= list.length - 1;
  const v = $("player-video");
  v.src = mediaUrl(c.media, true);
  $("player").hidden = false;
  v.play().catch(() => {});
}

function stepPlayer(delta) {
  const list = visibleClips();
  const i = list.findIndex((x) => x.id === state.playing);
  const target = list[i + delta];
  if (target) openPlayer(target.id);
}

function closePlayer() {
  const v = $("player-video");
  v.pause();
  v.removeAttribute("src");
  v.load();
  $("player").hidden = true;
  state.playing = null;
}

$("player-video").addEventListener("error", () => {
  if (state.playing) toast("This clip could not be played.", { error: true });
});
$("player-prev").onclick = () => stepPlayer(-1);
$("player-next").onclick = () => stepPlayer(1);
$("player-close").onclick = closePlayer;
$("player-download").onclick = (ev) =>
  busy(ev.target, () => downloadClips([clipById(state.playing)].filter(Boolean)));
$("player-delete").onclick = async () => {
  const list = visibleClips();
  const i = list.findIndex((x) => x.id === state.playing);
  const neighbour = list[i + 1] || list[i - 1];
  const c = clipById(state.playing);
  if (c && (await deleteClips([c]))) {
    if (neighbour) openPlayer(neighbour.id);
    else closePlayer();
  }
};

// ------------------------------------------------------------------- live

async function openLive(device) {
  await closeLive();
  $("live-title").textContent = device.name;
  $("live-status").textContent = "Connecting to the camera…";
  $("live-restart").hidden = true;
  $("live").hidden = false;
  const session = { device, sid: null, player: null };
  state.live = session;
  try {
    const sid = await call("start_live", {
      kind: device.kind,
      network: device.network_id,
      id: device.id,
      serial: device.serial,
    });
    if (state.live !== session) return; // closed meanwhile
    session.sid = sid;
    $("live-status").textContent = "Waiting for video…";
    const video = $("live-video");
    const player = mpegts.createPlayer(
      { type: "mpegts", isLive: true, url: `${state.base}/live/${sid}` },
      {
        enableWorker: false,
        enableStashBuffer: false,
        liveBufferLatencyChasing: true,
        liveBufferLatencyMaxLatency: 3,
        liveBufferLatencyMinRemain: 0.8,
      },
    );
    session.player = player;
    player.on(mpegts.Events.ERROR, (type, detail) => {
      if (state.live === session && !$("live-status").textContent) {
        liveEnded(`Playback error (${detail || type})`);
      }
    });
    player.attachMediaElement(video);
    player.load();
    player.play().catch(() => {});
  } catch (e) {
    if (state.live === session) liveEnded(e.message);
  }
}

$("live-video").addEventListener("playing", () => {
  if (state.live) $("live-status").textContent = "";
});

function liveEnded(reason) {
  $("live-status").textContent = reason || "The live session ended.";
  $("live-restart").hidden = false;
  destroyLivePlayer();
}

function destroyLivePlayer() {
  const p = state.live && state.live.player;
  if (p) {
    try {
      p.pause();
      p.unload();
      p.detachMediaElement();
      p.destroy();
    } catch (_) {
      /* already gone */
    }
    state.live.player = null;
  }
}

async function closeLive() {
  if (!state.live) return;
  destroyLivePlayer();
  state.live = null;
  $("live").hidden = true;
  try {
    await invoke("stop_live");
  } catch (_) {
    /* nothing to stop */
  }
}

listen("live-ended", (ev) => {
  if (state.live && state.live.sid === ev.payload.sid) {
    liveEnded(ev.payload.reason || "The live session ended.");
  }
});

$("live-close").onclick = closeLive;
$("live-restart").onclick = () => state.live && openLive(state.live.device);

// --------------------------------------------------------------- keyboard

document.addEventListener("keydown", (ev) => {
  if (!$("pass").hidden) {
    if (ev.key === "Escape") $("pass-cancel").click();
    return;
  }
  if (!$("confirm").hidden) {
    if (ev.key === "Escape") $("confirm-no").click();
    return;
  }
  if (!$("player").hidden) {
    if (ev.key === "Escape") closePlayer();
    else if (ev.key === "ArrowLeft" && ev.target.tagName !== "VIDEO") stepPlayer(-1);
    else if (ev.key === "ArrowRight" && ev.target.tagName !== "VIDEO") stepPlayer(1);
  } else if (!$("live").hidden && ev.key === "Escape") {
    closeLive();
  }
});
document.addEventListener("contextmenu", (ev) => {
  if (!["INPUT", "VIDEO"].includes(ev.target.tagName)) ev.preventDefault();
});

enterApp().catch((e) => {
  showLogin();
  toast(String(e), { error: true });
});
