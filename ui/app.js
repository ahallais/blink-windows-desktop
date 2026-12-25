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
  modules: [], // Sync Modules that keep clips on a USB drive
  source: "", // "" = cloud, else "<network id>:<sync module id>"
  hidden: new Set(), // ids of the cameras whose clips are not shown
  selected: new Set(),
  playing: null, // clip id shown in the player
  chain: null, // clip ids the player plays one after the other (a group of the grid)
  live: null, // { device, sid, player }
};

// Choices that are kept between runs.
const prefs = Object.assign(
  { group: 10, layout: "flat", tlHeight: 0, daysAsc: false, zoom: 1 },
  (() => {
    try {
      return JSON.parse(localStorage.getItem("blink:prefs")) || {};
    } catch {
      return {};
    }
  })(),
);
function setPref(name, value) {
  prefs[name] = value;
  localStorage.setItem("blink:prefs", JSON.stringify(prefs));
}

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
const clipsKey = () => (state.source ? `clips:${state.source}` : "clips");
const saveClips = () => store(clipsKey(), { clips: state.clips, next: state.next });
function forgetLists() {
  for (const k of Object.keys(localStorage)) {
    if (k.endsWith(`:${state.account}`) && /^blink:(clips|devices|modules)/.test(k)) localStorage.removeItem(k);
  }
}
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
  tlStop();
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
    forgetLists();
    const mb = bytes / (1024 * 1024);
    toast(`Cache cleared (${mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`} freed).`);
  });

$("logout").onclick = async () => {
  await invoke("logout");
  forgetLists();
  state.clips = [];
  state.devices = [];
  state.modules = [];
  state.source = "";
  state.hidden.clear();
  tl.start = tl.end = null;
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
    state.modules = stored("modules") || [];
    renderCameras();
    renderFilter();
    renderSource();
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
  $("calendar").hidden = name !== "clips";
  if (name !== "clips") $("tl-video").pause();
  if (name === "clips" && !state.clipsLoaded) openClips();
}
for (const t of document.querySelectorAll(".tab")) t.onclick = () => showView(t.dataset.view);

// ---------------------------------------------------------------- cameras

const KIND_LABEL = { camera: "Camera", owl: "Mini", doorbell: "Doorbell" };

async function loadCameras() {
  try {
    const home = await call("get_home");
    state.devices = home.devices;
    state.modules = home.sync_modules || [];
    store("devices", state.devices);
    store("modules", state.modules);
    renderCameras();
    renderFilter();
    renderSource();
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
  state.hidden = new Set([...cameraList().keys()].filter((id) => id !== String(device.id)));
  showView("clips");
  if (state.clipsLoaded) filterChanged();
  else renderFilter();
}

// ------------------------------------------------------------------ clips

// The camera of a clip. A clip from a Sync Module only carries the camera's name.
const camId = (c) => (c.device_id != null ? String(c.device_id) : `n:${c.device_name || ""}`);

// id -> name of every camera: those of the account, then those only known from clips.
function cameraList() {
  const all = new Map(state.devices.map((d) => [String(d.id), d.name]));
  for (const c of state.clips) {
    if (!all.has(camId(c))) all.set(camId(c), c.device_name || "Camera");
  }
  return all;
}

// The camera menu mirrors `state.hidden`: all cameras, one camera, or some of them
// (chosen with the coloured keys of the timeline).
function renderFilter() {
  const sel = $("clip-filter");
  const all = cameraList();
  const shown = [...all.keys()].filter((id) => !state.hidden.has(id));
  const value = !state.hidden.size ? "" : shown.length === 1 ? shown[0] : "*";
  sel.replaceChildren(
    h("option", { value: "" }, "All cameras"),
    ...[...all].map(([id, name]) => h("option", { value: id }, name)),
    value === "*" ? h("option", { value: "*" }, `${shown.length} of ${all.size} cameras`) : null,
  );
  sel.value = value;
  $("filter-reset").hidden = !state.hidden.size;
}

function filterChanged() {
  state.selected.clear();
  renderFilter();
  renderClips();
  fillFiltered();
}

$("clip-filter").onchange = (ev) => {
  const v = ev.target.value;
  if (v === "*") return;
  state.hidden = new Set(v ? [...cameraList().keys()].filter((id) => id !== v) : []);
  filterChanged();
};
$("filter-reset").onclick = () => {
  state.hidden.clear();
  filterChanged();
};
function toggleCamera(id) {
  if (!state.hidden.delete(id)) state.hidden.add(id);
  filterChanged();
}

// Where the clips come from: Blink's cloud, or the USB drive of a Sync Module.
function renderSource() {
  const sel = $("clip-source");
  sel.replaceChildren(
    h("option", { value: "" }, "Cloud"),
    ...state.modules.map((m) =>
      h("option", { value: `${m.network_id}:${m.id}` }, `Local storage · ${m.network_name || m.name}`),
    ),
  );
  sel.value = state.source;
  if (sel.value !== state.source) sel.value = state.source = "";
  sel.hidden = !state.modules.length;
}
$("clip-source").onchange = (ev) => {
  closePlayer();
  tlStop();
  state.source = ev.target.value;
  state.clips = [];
  state.next = null;
  state.selected.clear();
  state.hidden.clear();
  tl.start = tl.end = null;
  renderFilter();
  renderClips();
  openClips();
};

const visibleClips = () =>
  state.hidden.size ? state.clips.filter((c) => !state.hidden.has(camId(c))) : state.clips;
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
const minuteFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });

// First visit of the clips tab: show the list saved by the last run, then ask
// Blink only for what changed since.
async function openClips() {
  const saved = stored(clipsKey());
  if (!saved || !Array.isArray(saved.clips) || !saved.clips.length) return reloadClips();
  state.clips = saved.clips;
  state.next = saved.next || null;
  state.clipsLoaded = true;
  renderFilter();
  renderClips();
  await (state.source ? loadLocalClips() : refreshRecentClips());
  fillFiltered();
}

// A Sync Module sends its whole list at once. That takes a few seconds, and each clip
// is uploaded by the module when it is first played or saved.
async function loadLocalClips() {
  if (state.loadingClips) return;
  const source = state.source;
  state.loadingClips = true;
  renderMore();
  try {
    const [network, sync] = source.split(":").map(Number);
    const r = await call("list_local_clips", { network, sync });
    if (state.source !== source) return;
    const byName = new Map(state.devices.map((d) => [d.name, d.id]));
    for (const c of r.clips) c.device_id = byName.get(c.device_name) ?? null;
    state.clips = r.clips.sort((a, b) => clipDate(b) - clipDate(a));
    state.next = null;
    const ids = new Set(state.clips.map((c) => c.id));
    for (const id of [...state.selected]) if (!ids.has(id)) state.selected.delete(id);
    saveClips();
  } catch (e) {
    toast(e.message, { error: true });
  } finally {
    state.loadingClips = false;
    renderFilter();
    renderClips();
    renderMore();
  }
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
    renderFilter();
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
  await (state.source ? loadLocalClips() : loadMoreClips());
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
    renderFilter();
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
  while (state.hidden.size && state.next && visibleClips().length < 24 && guard++ < 8) {
    await loadMoreClips();
  }
}

function renderMore() {
  const el = $("clips-more");
  $("clip-source").disabled = state.loadingClips;
  if (state.loadingClips) {
    el.replaceChildren(
      h("span", { class: "spin" }, state.source ? "Asking the Sync Module for its clips…" : "Loading clips…"),
    );
  } else if (state.next) {
    el.replaceChildren(h("button", { onclick: loadMoreClips }, "Load older clips"));
  } else {
    el.replaceChildren();
  }
}

function renderClips() {
  renderCalendar();
  if (tl.on) {
    renderTimeline();
    updateSelectionUi();
    return;
  }
  const root = $("clips");
  const clips = visibleClips();
  const groups = new Map();
  for (const c of clips) {
    const key = dayStart(clipTime(c));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const nodes = [];
  for (const [day, list] of groups) {
    nodes.push(
      h("div", { class: "day", "data-day": day }, dayFmt.format(new Date(day))),
      h(
        "div",
        { class: "grid clips" },
        burstsOf(list).map((b) => (b.length > 1 ? burstBox(b) : clipCard(b[0]))),
      ),
    );
  }
  if (!clips.length && !state.loadingClips) {
    nodes.push(h("div", { class: "empty" }, "No clips."));
  }
  root.replaceChildren(...nodes);
  updateSelectionUi();
}

// Clips that follow each other within the chosen delay are one event seen by several
// cameras: they are shown together. A delivery crosses the cameras in seconds, an
// animal may take minutes, hence the choice. `list` is in display order, newest first.
const GROUP_CHOICES = [
  [0, "Off"],
  [10, "10 s"],
  [20, "20 s"],
  [30, "30 s"],
  [60, "1 min"],
  [120, "2 min"],
  [300, "5 min"],
  [600, "10 min"],
];
$("clip-group").replaceChildren(...GROUP_CHOICES.map(([v, label]) => h("option", { value: String(v) }, label)));
$("clip-group").value = String(prefs.group);
$("clip-group").onchange = (ev) => {
  setPref("group", Number(ev.target.value));
  renderClips();
};
function burstsOf(list) {
  const gap = prefs.group * 1000;
  const bursts = [];
  let before = 0;
  for (const c of list) {
    const t = clipDate(c).getTime();
    const last = bursts[bursts.length - 1];
    if (last && gap && Math.abs(before - t) <= gap) last.push(c);
    else bursts.push([c]);
    before = t;
  }
  return bursts;
}

// "18:50 (42 - 44)": the minute, then the seconds of the first and last clip.
function burstLabel(clips) {
  const times = clips.map((c) => clipDate(c).getTime());
  const first = new Date(Math.min(...times));
  const last = new Date(Math.max(...times));
  if (minuteFmt.format(first) !== minuteFmt.format(last)) {
    return [`${timeFmt.format(first)} - ${timeFmt.format(last)}`];
  }
  return [
    minuteFmt.format(first),
    h("span", { class: "muted" }, ` (${pad(first.getSeconds())} - ${pad(last.getSeconds())})`),
  ];
}

function burstBox(clips) {
  // Played in the order things happened, whatever the order of the list.
  const chain = [...clips].sort((a, b) => clipDate(a) - clipDate(b)).map((c) => c.id);
  return h(
    "div",
    { class: `burst n${Math.min(clips.length, 4)}`, "data-ids": chain.join(",") },
    clips.map(clipCard),
    h(
      "div",
      { class: "burst-time" },
      h(
        "button",
        {
          class: "primary burst-play",
          title: `Play these ${clips.length} clips one after the other`,
          onclick: () => openPlayer(chain[0], chain),
        },
        "▶",
      ),
      h("span", {}, burstLabel(clips), h("span", { class: "muted" }, ` · ${clips.length} clips`)),
    ),
  );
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
      "data-id": c.id,
      onclick: () => openPlayer(c.id),
    },
    h(
      "div",
      { class: "thumb" },
      c.thumbnail
        ? h("img", { src: mediaUrl(c.thumbnail, true), alt: "", loading: "lazy" })
        : h("div", { class: "no-thumb" }, c.device_name || ""),
      h("div", { class: "play" }, "▶"),
      check,
      c.seconds
        ? h("span", { class: "badge" }, `${c.seconds}s`)
        : c.kb
          ? h("span", { class: "badge" }, `${(c.kb / 1024).toFixed(1)} MB`)
          : null,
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
  const of = state.hidden.size ? ` of ${state.clips.length}` : "";
  $("clip-count").textContent = `${shown}${of} clip${shown === 1 && !of ? "" : "s"}${state.next ? " loaded" : ""}`;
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

// Where a clip goes below the save folder, and under which name.
const LAYOUTS = [
  ["flat", "All clips in one folder"],
  ["camera", "A folder per camera"],
  ["day", "A folder per day"],
  ["backup", "Like a Sync Module backup (blink_backup\\YY-MM, UTC)"],
];
function savePlace(c) {
  const d = clipDate(c);
  if (prefs.layout === "backup") {
    // blink_backup/20-09/01-20-21-38_Outdoor_1234567.mp4: day, time (UTC), camera, id.
    const yy = pad(d.getUTCFullYear() % 100);
    return {
      sub: `blink_backup/${yy}-${pad(d.getUTCMonth() + 1)}`,
      name:
        `${pad(d.getUTCDate())}-${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}-${pad(d.getUTCSeconds())}` +
        `_${c.device_name || "Camera"}_${c.device_id ?? c.id}`,
    };
  }
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const sub = prefs.layout === "camera" ? c.device_name || "Camera" : prefs.layout === "day" ? day : "";
  return { sub, name: clipName(c) };
}

async function downloadClips(clips) {
  if (!clips.length) return;
  toast(`Saving ${clips.length} clip${clips.length === 1 ? "" : "s"}…`, { sticky: true });
  const r = await call("download_clips", {
    items: clips.map((c) => ({ media: c.media, ...savePlace(c) })),
  });
  const actions = [
    { label: "Open folder", run: () => invoke("open_folder", { path: r.dir }) },
    { label: "Change folder", run: openSettings },
  ];
  if (r.failed.length) {
    toast(`Saved ${r.saved}, failed ${r.failed.length}: ${r.failed[0]}`, { error: true, actions });
  } else {
    toast(`Saved ${r.saved} clip${r.saved === 1 ? "" : "s"} to ${r.dir}`, { actions });
  }
}

// --------------------------------------------------------------- settings

async function openSettings() {
  $("toast").hidden = true;
  $("settings-layout").replaceChildren(...LAYOUTS.map(([v, label]) => h("option", { value: v }, label)));
  $("settings-layout").value = prefs.layout;
  $("settings-dir").textContent = (await call("get_download_dir").catch(() => null)) || "No folder chosen";
  $("settings").hidden = false;
}
$("open-settings").onclick = openSettings;
$("settings-close").onclick = () => ($("settings").hidden = true);
$("settings-layout").onchange = (ev) => setPref("layout", ev.target.value);
$("settings-change").onclick = (ev) =>
  busy(ev.target, async () => {
    const dir = await call("choose_download_dir");
    if (dir) $("settings-dir").textContent = dir;
  });
$("settings-open").onclick = () =>
  invoke("open_folder", { path: $("settings-dir").textContent }).catch(() =>
    toast("This folder does not exist yet: it is created with the first saved clip.", { error: true }),
  );

listen("download-progress", (ev) => {
  const { done, total } = ev.payload;
  if (total > 1 && done < total) toast(`Saving ${done} / ${total}…`, { sticky: true });
});

async function deleteClips(clips) {
  if (!clips.length) return false;
  const ok = await confirmDelete(
    clips.length === 1
      ? `Delete this clip (${clipName(clips[0])}) from ${state.source ? "the Sync Module" : "your Blink account"}? This cannot be undone.`
      : `Delete ${clips.length} clips from ${state.source ? "the Sync Module" : "your Blink account"}? This cannot be undone.`,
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

// `chain`: clip ids to play one after the other, starting at `id`. Stepping to a clip
// outside the chain ends it.
function openPlayer(id, chain) {
  const c = clipById(id);
  if (!c) return;
  state.playing = id;
  if (chain) state.chain = chain;
  else if (state.chain && !state.chain.includes(id)) state.chain = null;
  const place = state.chain ? ` · ${state.chain.indexOf(id) + 1} / ${state.chain.length}` : "";
  $("player-title").textContent = c.device_name || "";
  $("player-sub").textContent = `${dayFmt.format(clipDate(c))} · ${timeFmt.format(clipDate(c))}${place}`;
  // Fetch the following clip of the chain now, so that it starts without a pause.
  const after = state.chain && clipById(state.chain[state.chain.indexOf(id) + 1]);
  state.warm = after ? h("video", { preload: "auto", muted: true, src: mediaUrl(after.media, true) }) : null;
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
  state.chain = null;
  state.warm = null;
}

$("player-video").addEventListener("error", () => {
  if (state.playing) toast("This clip could not be played.", { error: true });
});
$("player-video").addEventListener("ended", () => {
  const next = state.chain && state.chain[state.chain.indexOf(state.playing) + 1];
  if (next) openPlayer(next);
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

// --------------------------------------------------------------- timeline

// A ribbon per day with every loaded clip on it, and two markers: the clips between
// the markers play one after the other in a single player.
const DAY_MS = 86400000;
const LANE = 9; // height of a camera lane in a ribbon, px
const CAM_COLORS = ["#38bdf8", "#fbbf24", "#4ade80", "#f472b6", "#a78bfa", "#fb923c", "#2dd4bf", "#f87171"];
const tl = {
  on: false,
  start: null, // markers, ms
  end: null,
  reverse: false, // play newest first
  current: null, // id of the clip in the timeline player
  errors: 0, // clips in a row that failed to play
  days: [], // { day, strip, items, range, from, to, head }
  cameras: new Map(), // device id -> { name, color, row }
  blocks: new Map(), // clip id -> its block on the ribbon
};
const shortDayFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });
const clipTime = (c) => clipDate(c).getTime();
function dayStart(t) {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function setClipsMode(mode) {
  tl.on = mode === "timeline";
  for (const b of $("clips-mode").children) b.classList.toggle("on", b.dataset.mode === mode);
  $("clips").hidden = tl.on;
  $("timeline").hidden = !tl.on;
  for (const id of ["clips-select-all", "clips-download", "clips-delete", "clip-group-label"]) $(id).hidden = tl.on;
  if (!tl.on) tlStop();
  renderClips();
}
for (const b of $("clips-mode").children) b.onclick = () => setClipsMode(b.dataset.mode);

function renderTimeline() {
  const clips = visibleClips();
  // A colour per camera, the same whatever is hidden. Hidden cameras keep their key in
  // the legend, where a click brings them back, but lose their lane.
  const withClips = new Set(state.clips.map(camId));
  tl.cameras = new Map();
  let row = 0;
  [...cameraList()].forEach(([id, name], i) => {
    if (!withClips.has(id)) return;
    const hidden = state.hidden.has(id);
    tl.cameras.set(id, { name, color: CAM_COLORS[i % CAM_COLORS.length], hidden, row: hidden ? -1 : row++ });
  });
  if (tl.start == null && clips.length) {
    tl.start = dayStart(clipTime(clips[0])); // the latest day with clips
    tl.end = tl.start + DAY_MS;
  }

  const byDay = new Map();
  for (const c of clips) {
    const day = dayStart(clipTime(c));
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(c);
  }
  const height = Math.max(row, 2) * LANE + 7;
  tl.blocks = new Map();
  const days = [...byDay].sort((a, b) => (prefs.daysAsc ? a[0] - b[0] : b[0] - a[0]));
  tl.days = days.map(([day, list]) => {
    const items = list.map((c) => {
      const cam = tl.cameras.get(camId(c));
      const f0 = (clipTime(c) - day) / DAY_MS;
      const f1 = f0 + ((c.seconds || 0) * 1000) / DAY_MS;
      const el = h("div", {
        class: `tl-clip${c.id === tl.current ? " on" : ""}`,
        style:
          `left:${f0 * 100}%;width:${(f1 - f0) * 100}%;top:${4 + cam.row * LANE}px;` +
          `height:${LANE - 2}px;background:${cam.color}`,
      });
      tl.blocks.set(c.id, el);
      return { c, f0, f1, row: cam.row, el };
    });
    const d = {
      day,
      items,
      range: h("div", { class: "tl-range" }),
      from: h("div", { class: "tl-handle", title: "Start marker: drag" }),
      to: h("div", { class: "tl-handle", title: "End marker: drag" }),
      head: h("div", { class: "tl-head", hidden: true }),
    };
    d.strip = h("div", { class: "tl-strip", style: `height:${height}px` }, d.range, items.map((it) => it.el), d.head, d.from, d.to);
    d.row = h(
      "div",
      { class: "tl-row" },
      h(
        "button",
        {
          class: "tl-label",
          title: "Put the markers around this day",
          onclick: () => {
            tl.start = day;
            tl.end = day + DAY_MS;
            updateRange();
          },
        },
        shortDayFmt.format(new Date(day)),
        h("span", { class: "muted small" }, ` · ${list.length}`),
      ),
      d.strip,
    );
    return d;
  });

  $("tl-legend").replaceChildren(
    ...[...tl.cameras].map(([id, cam]) =>
      h(
        "button",
        {
          class: `tl-key${cam.hidden ? " off" : ""}`,
          title: cam.hidden ? `Show the clips of ${cam.name}` : `Hide the clips of ${cam.name}`,
          onclick: () => toggleCamera(id),
        },
        h("i", { style: `background:${cam.color}` }),
        cam.name,
      ),
    ),
    state.hidden.size ? h("button", { class: "link", onclick: () => $("filter-reset").click() }, "Show all") : null,
    h("span", { class: "spacer" }),
    h("span", { class: "muted" }, "Drag on a ribbon or move the markers to choose what plays; click a clip to play it"),
  );
  // Every hour is marked once the ribbon is wide enough.
  const step = prefs.zoom >= 4 ? 1 : 3;
  const hours = Array.from({ length: 24 / step }, (_, i) => i * step);
  const top = h(
    "div",
    { class: "tl-row tl-top" },
    h("span", { class: "tl-label" }),
    h(
      "div",
      { class: "tl-axis" },
      hours.map((hr) => h("span", { style: `left:${(hr / 24) * 100}%` }, `${pad(hr)}:00`)),
    ),
  );
  const inner = h("div", { class: "tl-inner", style: `--zoom:${prefs.zoom}` }, top, tl.days.map((d) => d.row));
  $("tl-days").replaceChildren(
    ...(clips.length
      ? [inner]
      : state.loadingClips
        ? []
        : [h("div", { class: "empty" }, state.hidden.size ? "No clips for the cameras shown." : "No clips.")]),
  );
  $("tl-days-order").textContent = prefs.daysAsc ? "Days: oldest on top" : "Days: newest on top";
  $("tl-zoom").textContent = `${prefs.zoom}×`;
  $("tl-zoom-out").disabled = prefs.zoom <= ZOOMS[0];
  $("tl-zoom-in").disabled = prefs.zoom >= ZOOMS[ZOOMS.length - 1];
  updateRange();
  movePlayhead();
}

// Widen the ribbons (they then scroll sideways), keeping the middle of the view in place.
const ZOOMS = [1, 2, 4, 8, 16];
function setZoom(delta) {
  const z = ZOOMS[ZOOMS.indexOf(prefs.zoom) + delta];
  if (!z) return;
  const el = $("tl-days");
  const label = 152;
  const mid = (el.scrollLeft + (el.clientWidth - label) / 2) / Math.max(1, el.scrollWidth - label);
  setPref("zoom", z);
  renderTimeline();
  el.scrollLeft = mid * (el.scrollWidth - label) - (el.clientWidth - label) / 2;
}
$("tl-zoom-out").onclick = () => setZoom(-1);
$("tl-zoom-in").onclick = () => setZoom(1);
$("tl-days-order").onclick = () => {
  setPref("daysAsc", !prefs.daysAsc);
  renderTimeline();
};

// The bar under the player: drag it to make the player taller or smaller.
function setStageHeight(px) {
  if (px) $("tl-video").style.height = `${Math.round(Math.min(Math.max(px, 110), innerHeight - 300))}px`;
  else $("tl-video").style.height = "";
}
setStageHeight(prefs.tlHeight);
{
  const bar = $("tl-resize");
  let from = null;
  bar.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    from = { y: ev.clientY, h: $("tl-video").offsetHeight };
    bar.setPointerCapture(ev.pointerId);
    ev.preventDefault();
  });
  bar.addEventListener("pointermove", (ev) => from && setStageHeight(from.h + ev.clientY - from.y));
  const end = () => {
    if (from) setPref("tlHeight", $("tl-video").offsetHeight);
    from = null;
  };
  bar.addEventListener("pointerup", end);
  bar.addEventListener("pointercancel", end);
  bar.addEventListener("dblclick", () => {
    setPref("tlHeight", 0);
    setStageHeight(0);
  });
  addEventListener("resize", () => setStageHeight(prefs.tlHeight));
}

// The clips between the markers, in playing order.
function tlQueue() {
  const dir = tl.reverse ? -1 : 1;
  return visibleClips()
    .filter((c) => clipTime(c) >= tl.start && clipTime(c) < tl.end)
    .sort((a, b) => (clipTime(a) - clipTime(b)) * dir);
}

function momentText(t) {
  return `${shortDayFmt.format(new Date(t))} ${minuteFmt.format(new Date(t))}`;
}

function updateRange() {
  for (const d of tl.days) {
    const a = Math.max(tl.start, d.day);
    const b = Math.min(tl.end, d.day + DAY_MS);
    d.range.hidden = b <= a;
    d.range.style.left = `${((a - d.day) / DAY_MS) * 100}%`;
    d.range.style.width = `${((b - a) / DAY_MS) * 100}%`;
    d.from.hidden = tl.start < d.day || tl.start >= d.day + DAY_MS;
    d.from.style.left = `${((tl.start - d.day) / DAY_MS) * 100}%`;
    d.to.hidden = tl.end <= d.day || tl.end > d.day + DAY_MS;
    d.to.style.left = `${((tl.end - d.day) / DAY_MS) * 100}%`;
  }
  const q = tl.start == null ? [] : tlQueue();
  const secs = q.reduce((n, c) => n + (c.seconds || 0), 0);
  // Clips from a Sync Module have no known length.
  const length = !secs ? "" : secs >= 90 ? `${Math.round(secs / 60)} min` : `${secs} s`;
  $("tl-summary").textContent = q.length
    ? `${momentText(tl.start)} → ${momentText(tl.end - 1)} · ${q.length} clip${q.length === 1 ? "" : "s"}${length && ` · ${length}`}`
    : "";
  $("tl-play").disabled = !q.length;
  $("tl-play").textContent = q.length
    ? `▶  Play ${q.length} clip${q.length === 1 ? "" : "s"}${length && ` (${length})`}`
    : "No clips between the markers";
  $("tl-order").textContent = tl.reverse ? "Play: newest first" : "Play: oldest first";
  updateNow();
}

function updateNow() {
  const c = tl.current && clipById(tl.current);
  const q = c ? tlQueue() : [];
  const i = q.indexOf(c);
  $("tl-now").textContent = c ? c.device_name || "" : "";
  $("tl-sub").textContent = c
    ? `${momentText(clipTime(c))}:${pad(clipDate(c).getSeconds())}${i >= 0 ? ` · ${i + 1} / ${q.length}` : ""}`
    : "";
  $("tl-prev").disabled = $("tl-next").disabled = !c;
}

function tlPlay(c) {
  const before = tl.blocks.get(tl.current);
  if (before) before.classList.remove("on");
  tl.current = c.id;
  const block = tl.blocks.get(c.id);
  if (block) {
    block.classList.add("on");
    block.parentElement.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  $("tl-idle").hidden = true;
  const v = $("tl-video");
  v.src = mediaUrl(c.media, true);
  v.play().catch(() => {});
  updateNow();
  movePlayhead();
  // Fetch the following clip now, so that it starts without a pause.
  const q = tlQueue();
  const next = q[q.indexOf(c) + 1];
  if (next) {
    tl.warm = h("video", { preload: "auto", muted: true, src: mediaUrl(next.media, true) });
  }
}

// The clip `delta` places after the current one in playing order; the range may have
// moved since, so the current clip is not always in the queue.
function tlStep(delta) {
  const q = tlQueue();
  const c = tl.current && clipById(tl.current);
  if (!c) return q.length ? tlPlay(q[0]) : undefined;
  let i = q.indexOf(c);
  if (i >= 0) {
    i += delta;
  } else {
    const dir = tl.reverse ? -1 : 1;
    const after = q.findIndex((x) => (clipTime(x) - clipTime(c)) * dir > 0);
    i = delta > 0 ? (after < 0 ? q.length : after) : (after < 0 ? q.length : after) - 1;
  }
  if (q[i]) tlPlay(q[i]);
  else if (delta > 0) tlStop();
}

function tlStop() {
  const v = $("tl-video");
  v.pause();
  v.removeAttribute("src");
  v.load();
  const block = tl.blocks.get(tl.current);
  if (block) block.classList.remove("on");
  tl.current = null;
  tl.warm = null;
  $("tl-idle").hidden = false;
  updateNow();
  movePlayhead();
}

function movePlayhead() {
  const c = tl.current && clipById(tl.current);
  const t = c ? clipTime(c) + ($("tl-video").currentTime || 0) * 1000 : null;
  for (const d of tl.days) {
    d.head.hidden = t == null || t < d.day || t >= d.day + DAY_MS;
    if (!d.head.hidden) d.head.style.left = `${((t - d.day) / DAY_MS) * 100}%`;
  }
}

$("tl-play").onclick = () => tlStep(1);
$("tl-prev").onclick = () => tlStep(-1);
$("tl-next").onclick = () => tlStep(1);
$("tl-order").onclick = () => {
  tl.reverse = !tl.reverse;
  updateRange();
};
$("tl-video").addEventListener("timeupdate", movePlayhead);
$("tl-video").addEventListener("playing", () => (tl.errors = 0));
$("tl-video").addEventListener("ended", () => tlStep(1));
$("tl-video").addEventListener("error", () => {
  if (!tl.current) return;
  if (++tl.errors >= 3) {
    tl.errors = 0;
    tlStop();
    toast("The clips could not be played.", { error: true });
  } else {
    toast("A clip could not be played; it was skipped.", { error: true });
    tlStep(1);
  }
});

// The ribbon under the pointer (or the nearest one) and the time at the pointer.
function ribbonAt(ev) {
  let best = null;
  let gap = Infinity;
  for (const d of tl.days) {
    const r = d.strip.getBoundingClientRect();
    const dy = ev.clientY < r.top ? r.top - ev.clientY : ev.clientY > r.bottom ? ev.clientY - r.bottom : 0;
    if (dy < gap) {
      gap = dy;
      best = { d, r };
    }
  }
  if (!best) return null;
  const f = Math.min(1, Math.max(0, (ev.clientX - best.r.left) / best.r.width));
  const inside = gap === 0 && ev.clientX >= best.r.left && ev.clientX <= best.r.right;
  return { ...best, inside, t: best.d.day + Math.round(f * 1440) * 60000 }; // whole minutes
}

// The clip drawn at the pointer. Blocks are a few pixels wide, so near is enough.
function clipAt(ev) {
  const p = ribbonAt(ev);
  if (!p || !p.inside) return null;
  const x = ev.clientX - p.r.left;
  const row = Math.floor((ev.clientY - p.r.top - 4) / LANE);
  let best = null;
  let near = 7;
  for (const it of p.d.items) {
    const x0 = it.f0 * p.r.width;
    const x1 = Math.max(x0 + 3, it.f1 * p.r.width);
    const dist = (x < x0 ? x0 - x : x > x1 ? x - x1 : 0) + (it.row === row ? 0 : 3);
    if (dist < near) {
      near = dist;
      best = { c: it.c, r: p.r, strip: p.d.strip };
    }
  }
  return best;
}

let tipFor = null;
function showTip(hit, ev) {
  const tip = $("tl-tip");
  for (const d of tl.days) d.strip.classList.toggle("over", !!hit && hit.strip === d.strip);
  if (!hit) {
    tip.hidden = true;
    tipFor = null;
    return;
  }
  const c = hit.c;
  if (tipFor !== c.id) {
    tipFor = c.id;
    const cam = tl.cameras.get(camId(c));
    tip.replaceChildren(
      c.thumbnail ? h("img", { src: mediaUrl(c.thumbnail, true), alt: "" }) : "",
      h(
        "div",
        {},
        h("i", { style: `background:${cam ? cam.color : "transparent"}` }),
        h("strong", {}, c.device_name || ""),
        h("br"),
        h("span", { class: "muted small" }, `${timeFmt.format(clipDate(c))}${c.seconds ? ` · ${c.seconds} s` : ""}`),
      ),
    );
  }
  tip.hidden = false;
  const w = tip.offsetWidth;
  const ht = tip.offsetHeight;
  tip.style.left = `${Math.min(innerWidth - w - 8, Math.max(8, ev.clientX - w / 2))}px`;
  tip.style.top = `${hit.r.top - ht - 8 >= 8 ? hit.r.top - ht - 8 : hit.r.bottom + 8}px`;
}

// Dragging a marker moves it; dragging on a ribbon draws a new range, also across
// days; a plain click on a clip plays it.
let drag = null;
$("tl-days").addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
  const handle = ev.target.closest(".tl-handle");
  const p = ribbonAt(ev);
  if (handle) {
    drag = { kind: tl.days.some((d) => d.from === handle) ? "start" : "end" };
  } else if (p && ev.target.closest(".tl-strip")) {
    drag = { kind: "new", anchor: p.t, x: ev.clientX, y: ev.clientY, moved: false };
  } else {
    return;
  }
  ev.preventDefault();
  $("tl-days").setPointerCapture(ev.pointerId);
  showTip(null);
});
$("tl-days").addEventListener("pointermove", (ev) => {
  if (!drag) return showTip(clipAt(ev), ev);
  const p = ribbonAt(ev);
  if (!p) return;
  if (drag.kind === "start") {
    tl.start = Math.min(p.t, tl.end - 60000);
  } else if (drag.kind === "end") {
    tl.end = Math.max(p.t, tl.start + 60000);
  } else {
    if (!drag.moved && Math.hypot(ev.clientX - drag.x, ev.clientY - drag.y) < 5) return;
    drag.moved = true;
    tl.start = Math.min(drag.anchor, p.t);
    tl.end = Math.max(drag.anchor, p.t, tl.start + 60000);
  }
  updateRange();
});
function endDrag(ev) {
  const d = drag;
  drag = null;
  if (!d) return;
  if (d.kind === "new" && !d.moved && ev.type === "pointerup") {
    const hit = clipAt(ev);
    if (hit) {
      // Outside the markers: move them around the day of that clip.
      if (clipTime(hit.c) < tl.start || clipTime(hit.c) >= tl.end) {
        tl.start = dayStart(clipTime(hit.c));
        tl.end = tl.start + DAY_MS;
        updateRange();
      }
      tlPlay(hit.c);
    }
  }
}
$("tl-days").addEventListener("pointerup", endDrag);
$("tl-days").addEventListener("pointercancel", endDrag);
$("tl-days").addEventListener("pointerleave", () => drag || showTip(null));
$("tl-days").addEventListener("scroll", (ev) => {
  showTip(null);
  const el = ev.target;
  if (state.next && !state.loadingClips && el.scrollTop + el.clientHeight > el.scrollHeight - 200) {
    loadMoreClips();
  }
});

// --------------------------------------------------------------- calendar

// A month in the side column: the days with clips are marked, and a click goes there.
const cal = { month: null };
const monthFmt = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
const weekdayFmt = new Intl.DateTimeFormat(undefined, { weekday: "narrow" });
const firstWeekday = (() => {
  try {
    const loc = new Intl.Locale(navigator.language);
    return ((loc.getWeekInfo ? loc.getWeekInfo() : loc.weekInfo).firstDay || 1) % 7; // 0 = Sunday
  } catch {
    return 1;
  }
})();

function renderCalendar() {
  const counts = new Map();
  for (const c of visibleClips()) {
    const day = dayStart(clipTime(c));
    counts.set(day, (counts.get(day) || 0) + 1);
  }
  const days = [...counts.keys()];
  if (cal.month == null) cal.month = new Date(days.length ? Math.max(...days) : Date.now());
  const y = cal.month.getFullYear();
  const m = cal.month.getMonth();
  const most = Math.max(1, ...counts.values());
  const today = dayStart(Date.now());
  const cells = [];
  for (let i = 0; i < 7; i++) {
    // 2023-01-01 was a Sunday.
    cells.push(h("span", { class: "cal-wd" }, weekdayFmt.format(new Date(2023, 0, 1 + ((firstWeekday + i) % 7)))));
  }
  const lead = (new Date(y, m, 1).getDay() - firstWeekday + 7) % 7;
  for (let i = 0; i < lead; i++) cells.push(h("span", {}));
  const last = new Date(y, m + 1, 0).getDate();
  for (let d = 1; d <= last; d++) {
    const day = new Date(y, m, d).getTime();
    const n = counts.get(day) || 0;
    cells.push(
      h(
        "button",
        {
          class: `cal-day${n ? " has" : ""}${day === today ? " today" : ""}`,
          disabled: !n,
          title: n ? `${dayFmt.format(new Date(day))}: ${n} clip${n === 1 ? "" : "s"}` : null,
          style: n ? `--fill:${Math.round(25 + (n / most) * 60)}%` : null,
          onclick: () => goToDay(day),
        },
        String(d),
      ),
    );
  }
  const step = (delta) => () => {
    cal.month = new Date(y, m + delta, 1);
    renderCalendar();
  };
  const oldest = days.length ? Math.min(...days) : null;
  $("calendar").replaceChildren(
    ...[
    h(
      "div",
      { class: "cal-head" },
      h("button", { title: "Previous month", onclick: step(-1) }, "‹"),
      h("strong", {}, monthFmt.format(cal.month)),
      h("button", { title: "Next month", onclick: step(1) }, "›"),
    ),
    h("div", { class: "cal-grid" }, cells),
    state.next && oldest != null
      ? h(
          "div",
          { class: "cal-foot muted small" },
          `Loaded back to ${shortDayFmt.format(new Date(oldest))}. `,
          h("button", { class: "link", disabled: state.loadingClips, onclick: loadMoreClips }, "Load older"),
        )
      : null,
    ].filter(Boolean),
  );
}

function goToDay(day) {
  if (tl.on) {
    const d = tl.days.find((x) => x.day === day);
    if (!d) return;
    tl.start = day;
    tl.end = day + DAY_MS;
    updateRange();
    d.row.scrollIntoView({ block: "center", behavior: "smooth" });
  } else {
    const head = $("clips").querySelector(`.day[data-day="${day}"]`);
    if (head) head.scrollIntoView({ block: "start", behavior: "smooth" });
  }
}

// ----------------------------------------------------------- context menu

function closeMenu() {
  $("menu").hidden = true;
}
function showMenu(ev, items) {
  const menu = $("menu");
  menu.replaceChildren(
    ...items.filter(Boolean).map((it) =>
      h(
        "button",
        {
          class: it.danger ? "danger" : "",
          onclick: () => {
            closeMenu();
            it.run();
          },
        },
        it.label,
      ),
    ),
  );
  menu.hidden = false;
  menu.style.left = `${Math.max(4, Math.min(ev.clientX, innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(ev.clientY, innerHeight - menu.offsetHeight - 4))}px`;
}
const saveNow = (clips) => downloadClips(clips).catch((e) => toast(e.message, { error: true }));

// Right click on a clip (a card, a block of the timeline, a playing video): save it.
document.addEventListener("contextmenu", (ev) => {
  closeMenu();
  const t = ev.target;
  if (t.tagName === "INPUT" || t.id === "live-video") return;
  ev.preventDefault();
  const card = t.closest(".clip[data-id]");
  const inTimeline = t.closest("#tl-days");
  let clip = null;
  if (card) clip = clipById(card.dataset.id);
  else if (inTimeline) clip = (clipAt(ev) || {}).c;
  else if (t.id === "tl-video") clip = clipById(tl.current);
  else if (t.id === "player-video") clip = clipById(state.playing);
  if (!clip) return;
  showTip(null);
  const burst = card && card.closest(".burst");
  const group = burst ? burst.dataset.ids.split(",").map(clipById).filter(Boolean) : [];
  const picked = state.selected.has(clip.id) ? [...state.selected].map(clipById).filter(Boolean) : [];
  showMenu(ev, [
    { label: `Save this clip (${clip.device_name || "clip"}, ${timeFmt.format(clipDate(clip))})`, run: () => saveNow([clip]) },
    group.length > 1 && { label: `Save the ${group.length} clips of this group`, run: () => saveNow(group) },
    picked.length > 1 && { label: `Save the ${picked.length} selected clips`, run: () => saveNow(picked) },
    (card || inTimeline) && {
      label: "Play",
      run: () => {
        if (!inTimeline) return openPlayer(clip.id);
        if (clipTime(clip) < tl.start || clipTime(clip) >= tl.end) {
          tl.start = dayStart(clipTime(clip));
          tl.end = tl.start + DAY_MS;
          updateRange();
        }
        tlPlay(clip);
      },
    },
    { label: "Save folder and layout…", run: openSettings },
    {
      label: "Delete…",
      danger: true,
      run: async () => {
        const playing = tl.current === clip.id;
        if (!(await deleteClips([clip]))) return;
        if (playing) tlStop();
        if (state.playing === clip.id) closePlayer();
      },
    },
  ]);
});
document.addEventListener("pointerdown", (ev) => ev.target.closest("#menu") || closeMenu(), true);
document.addEventListener("scroll", closeMenu, true);
addEventListener("blur", closeMenu);

// --------------------------------------------------------------- keyboard

document.addEventListener("keydown", (ev) => {
  if (!$("menu").hidden && ev.key === "Escape") return closeMenu();
  if (!$("settings").hidden) {
    if (ev.key === "Escape") $("settings").hidden = true;
    return;
  }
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
  } else if (!$("live").hidden) {
    if (ev.key === "Escape") closeLive();
  } else if (tl.on && !$("view-clips").hidden && !["VIDEO", "INPUT", "SELECT"].includes(ev.target.tagName)) {
    if (ev.key === "ArrowLeft") tlStep(-1);
    else if (ev.key === "ArrowRight") tlStep(1);
  }
});
enterApp().catch((e) => {
  showLogin();
  toast(String(e), { error: true });
});
