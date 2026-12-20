const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const createLoader = require("./helpers/load-typescript.cjs");

const repoRoot = path.resolve(__dirname, "../..");
const jsYaml = require(
  path.join(repoRoot, "clash-verge-rev/node_modules/js-yaml"),
);

function createMemoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

function loadProfileMerge(options = {}) {
  const storage = createMemoryStorage(options.initialStorage);
  const profilesData = options.profilesData ?? {
    items: [],
    current: undefined,
  };
  const fileMap = new Map(Object.entries(options.files ?? {}));
  const readLog = [];
  const savedFiles = [];
  const createdProfiles = [];
  const patchedProfiles = [];
  const patchedConfigs = [];
  const notices = [];
  let enhanceCount = 0;

  const loader = createLoader(
    {
      "js-yaml": { default: jsYaml, ...jsYaml },
      swr: { mutate: async () => {} },
      "@/services/cmds": {
        createProfile: async (item, fileData) => {
          const uid = `created_${createdProfiles.length + 1}`;
          const created = { ...item, uid };
          createdProfiles.push({ item: created, fileData });
          profilesData.items.push(created);
          if (typeof fileData === "string") {
            fileMap.set(uid, fileData);
          }
        },
        deleteProfile: async (uid) => {
          profilesData.items = profilesData.items.filter((x) => x.uid !== uid);
          fileMap.delete(uid);
        },
        enhanceProfiles: async () => {
          enhanceCount += 1;
        },
        exportRuntimeYamlWebdav: async () => {},
        getProfiles: async () => ({
          ...profilesData,
          items: profilesData.items.map((x) => ({ ...x })),
        }),
        getVergeConfig: async () => ({}),
        patchProfile: async (uid, patch) => {
          patchedProfiles.push({ uid, patch });
          const target = profilesData.items.find((x) => x.uid === uid);
          if (target) Object.assign(target, patch);
        },
        patchProfilesConfig: async (patch) => {
          patchedConfigs.push(patch);
          if (patch.current) profilesData.current = patch.current;
        },
        readProfileFile: async (uid) => {
          readLog.push(uid);
          if (!fileMap.has(uid)) {
            throw new Error(`Missing profile file: ${uid}`);
          }
          return fileMap.get(uid);
        },
        saveProfileFile: async (uid, content) => {
          savedFiles.push({ uid, content });
          fileMap.set(uid, content);
        },
      },
      "@/services/notice-service": {
        showNotice: {
          info: (msg) => notices.push(["info", msg]),
          success: (msg) => notices.push(["success", msg]),
          error: (msg) => notices.push(["error", msg]),
        },
      },
      "@/services/proxy-connectivity-stats": {
        buildConnectivityScoreContext: () => ({
          priorDelayMs: 400,
          scoreFor: () => 0.5,
        }),
      },
      "@/services/proxy-connectivity-sync": {
        publishConnectivityReset: async () => {},
        runConnectivityPersistenceTransaction: async (fn) => fn(),
        scheduleConnectivityPersistenceSync: () => {},
      },
      "@tauri-apps/api/core": {
        invoke: async () => null,
      },
      "@/services/ui-preferences-backup": {
        GROUP_SUBSCRIPTION_ALL_SENTINEL: "__all__",
        normalizeGroupSubscriptionInclusion: (raw) => raw ?? {},
        readGroupSubscriptionInclusionFromStorage: () =>
          options.groupInclusion ?? {},
        syncGroupSubscriptionInclusionToBackupFile: async () => {},
        writeGroupSubscriptionInclusionToStorage: () => {},
        normalizeGroupRegionFilter: (raw) => raw ?? {},
        readGroupRegionFilterFromStorage: () =>
          options.groupRegionFilter ?? {},
        syncGroupRegionFilterToBackupFile: async () => {},
        writeGroupRegionFilterToStorage: () => {},
      },
      "@/services/webdav-status": {
        isHttpsWebdavUrl: () => false,
        isWebdavConfigured: () => false,
      },
      "@/utils/debug": {
        debugLog: () => {},
      },
    },
    {
      localStorage: storage,
      window: { localStorage: storage },
    },
  );

  const mod = loader("src/services/profile-merge.ts");
  return {
    mod,
    storage,
    fileMap,
    readLog,
    savedFiles,
    createdProfiles,
    patchedProfiles,
    patchedConfigs,
    notices,
    getEnhanceCount: () => enhanceCount,
  };
}

function makeSampleVlessRealityYaml() {
  return `port: 7890
socks-port: 7891
allow-lan: false
mode: rule
log-level: info
external-controller: 127.0.0.1:9090
dns:
  enable: true
  enhanced-mode: fake-ip
  nameserver:
    - 223.5.5.5
    - 119.29.29.29
  fallback:
    - 8.8.8.8
    - 1.1.1.1
proxies:
  - name: "香港"
    type: vless
    server: 192.0.2.10
    port: 8881
    uuid: 00000000-0000-4000-8000-000000000001
    network: tcp
    udp: true
    tls: true
    flow: xtls-rprx-vision
    servername: example.org
    client-fingerprint: chrome
    reality-opts:
      public-key: EXAMPLE_PUBLIC_KEY_HK_PLACEHOLDER
      short-id: ""
  - name: "西班牙1"
    type: vless
    server: 198.51.100.11
    port: 8881
    uuid: 00000000-0000-4000-8000-000000000002
    network: tcp
    udp: true
    tls: true
    flow: xtls-rprx-vision
    servername: example.org
    client-fingerprint: chrome
    reality-opts:
      public-key: EXAMPLE_PUBLIC_KEY_ES1_PLACEHOLDER
      short-id: ""
  - name: "西班牙2"
    type: vless
    server: 198.51.100.12
    port: 8881
    uuid: 00000000-0000-4000-8000-000000000003
    network: tcp
    udp: true
    tls: true
    flow: xtls-rprx-vision
    servername: example.org
    client-fingerprint: chrome
    reality-opts:
      public-key: EXAMPLE_PUBLIC_KEY_ES2_PLACEHOLDER
      short-id: ""
  - name: "迪拜"
    type: vless
    server: 203.0.113.13
    port: 8881
    uuid: 00000000-0000-4000-8000-000000000004
    network: tcp
    udp: true
    tls: true
    flow: xtls-rprx-vision
    servername: example.org
    client-fingerprint: chrome
    reality-opts:
      public-key: EXAMPLE_PUBLIC_KEY_AE_PLACEHOLDER
      short-id: ""
proxy-groups:
  - name: PROXY
    type: select
    proxies:
      - 自动选择
      - 香港
      - 西班牙1
      - 西班牙2
      - 迪拜
  - name: 自动选择
    type: url-test
    url: http://www.gstatic.com/generate_204
    interval: 300
    tolerance: 50
    proxies:
      - 香港
      - 西班牙1
      - 西班牙2
      - 迪拜
rules:
  - GEOIP,CN,DIRECT
  - MATCH,PROXY
`;
}

function makeTargetBaseYaml() {
  return `proxies: []
proxy-groups:
  - name: "🚀 节点选择"
    type: fallback
    proxies:
      - DIRECT
  - name: "🎯 全球直连"
    type: select
    proxies:
      - DIRECT
  - name: "🐟 漏网之鱼"
    type: select
    proxies:
      - "🚀 节点选择"
      - DIRECT
rules: []
`;
}

test("getMergeSourceCandidates excludes backups, Local-All, and managed runtime slots", () => {
  const { mod } = loadProfileMerge();
  const items = [
    { uid: "backup_top", type: "local", name: "Local-backup-0" },
    { uid: "primary_local", type: "local", name: "MainLocal" },
    { uid: "backup_1", type: "local", name: "Local-backup-1" },
    {
      uid: "backup_desc",
      type: "local",
      name: "CustomBackupName",
      desc: "auto backup before merge",
    },
    { uid: "local_all", type: "local", name: "Local-All" },
    {
      uid: "runtime_primary",
      type: "local",
      name: "Imported runtime YAML",
      desc: "Managed WebDAV runtime YAML slot",
    },
    {
      uid: "runtime_all",
      type: "local",
      name: "Imported runtime YAML (All)",
      desc: "Managed WebDAV runtime YAML slot (all nodes)",
    },
    { uid: "LRuntimeYaml_prefix", type: "local", name: "RuntimePrimary" },
    { uid: "LRuntimeYamlAll_extra", type: "local", name: "RuntimeAll" },
    { uid: "vps_local", type: "local", name: "自建VPS" },
    { uid: "sub_remote", type: "remote", name: "机场A" },
    { uid: "merge_item", type: "merge", name: "Merge" },
  ];

  const { targetIndex, targetProfile, candidates } =
    mod.getMergeSourceCandidates(items);
  assert.equal(targetProfile.uid, "primary_local");
  assert.ok(targetIndex >= 0);
  assert.deepEqual(
    candidates.map((x) => x.uid),
    ["vps_local", "sub_remote"],
  );
});

test("isProfileIncludedInMerge defaults remote to true and local to false", () => {
  const { mod } = loadProfileMerge();
  const remoteItem = { uid: "r1", type: "remote", name: "机场A" };
  const localItem = { uid: "l1", type: "local", name: "自建VPS" };

  assert.equal(mod.isProfileIncludedInMerge(remoteItem, {}), true);
  assert.equal(mod.isProfileIncludedInMerge(remoteItem, { r1: false }), false);
  assert.equal(mod.isProfileIncludedInMerge(localItem, {}), false);
  assert.equal(mod.isProfileIncludedInMerge(localItem, { l1: true }), true);
  assert.equal(mod.isProfileIncludedInMerge(localItem, { l1: false }), false);
});

test("generateMergedProfile respects local opt-in and never reads backups even if marked true", async () => {
  const remoteYaml = `proxies:
  - name: "美国 01"
    type: ss
    server: 192.0.2.50
    port: 443
    cipher: aes-128-gcm
    password: pass
    udp: true
`;
  const vpsYaml = makeSampleVlessRealityYaml();
  const mergeScriptSource = fs.readFileSync(
    path.join(repoRoot, "config/custom-merge-script.js"),
    "utf8",
  );

  // Case 1: local VPS omitted from inclusion -> defaults to excluded
  const env1 = loadProfileMerge({
    profilesData: {
      current: "primary_local",
      items: [
        { uid: "primary_local", type: "local", name: "MainLocal" },
        { uid: "Local-backup-1", type: "local", name: "Local-backup-1" },
        { uid: "vps_local", type: "local", name: "自建VPS" },
        { uid: "sub_remote", type: "remote", name: "机场A" },
      ],
    },
    files: {
      primary_local: makeTargetBaseYaml(),
      "Local-backup-1": vpsYaml,
      vps_local: vpsYaml,
      sub_remote: remoteYaml,
      MergeScript: mergeScriptSource,
    },
  });

  await env1.mod.generateMergedProfile({ "Local-backup-1": true });
  assert.deepEqual(
    env1.notices.filter(([level]) => level === "error"),
    [],
  );
  assert.ok(!env1.readLog.includes("vps_local"));
  assert.ok(!env1.readLog.includes("Local-backup-1"));
  assert.ok(env1.readLog.includes("sub_remote"));
  const merged1 = jsYaml.load(env1.fileMap.get("primary_local"));
  assert.deepEqual(
    Array.from(merged1.proxies, (p) => p.name),
    ["🇺🇸 机场A 01"],
  );

  // Case 2: local VPS explicitly opted in -> merged alongside remote, backup still ignored
  const env2 = loadProfileMerge({
    profilesData: {
      current: "primary_local",
      items: [
        { uid: "primary_local", type: "local", name: "MainLocal" },
        {
          uid: "backup_custom",
          type: "local",
          name: "MySnap",
          desc: "auto backup before merge",
        },
        { uid: "vps_local", type: "local", name: "自建VPS" },
        { uid: "sub_remote", type: "remote", name: "机场A" },
      ],
    },
    files: {
      primary_local: makeTargetBaseYaml(),
      backup_custom: remoteYaml,
      vps_local: vpsYaml,
      sub_remote: remoteYaml,
      MergeScript: mergeScriptSource,
    },
  });

  await env2.mod.generateMergedProfile({
    vps_local: true,
    backup_custom: true,
  });
  assert.deepEqual(
    env2.notices.filter(([level]) => level === "error"),
    [],
  );
  assert.ok(env2.readLog.includes("vps_local"));
  assert.ok(!env2.readLog.includes("backup_custom"));
  const merged2 = jsYaml.load(env2.fileMap.get("primary_local"));
  assert.deepEqual(
    Array.from(merged2.proxies, (p) => p.name),
    [
      "🇭🇰 自建VPS 01",
      "🇪🇸 自建VPS 01",
      "🇪🇸 自建VPS 02",
      "🇦🇪 自建VPS 01",
      "🇺🇸 机场A 01",
    ],
  );
});

test("VLESS Reality YAML converts cleanly through custom-merge-script and custom-clash-script", () => {
  const { mod } = loadProfileMerge();
  const vpsYaml = jsYaml.load(makeSampleVlessRealityYaml());
  const targetYaml = jsYaml.load(makeTargetBaseYaml());
  const mergeScriptSource = fs.readFileSync(
    path.join(repoRoot, "config/custom-merge-script.js"),
    "utf8",
  );
  const clashScriptSource = fs.readFileSync(
    path.join(repoRoot, "config/custom-clash-script.js"),
    "utf8",
  );

  const sourceProxies = vpsYaml.proxies.map((proxy) => ({
    ...proxy,
    [mod.MERGE_SOURCE_UID_SYMBOL]: "vps_local",
  }));

  const { proxies } = mod.executeMergeScript(
    mergeScriptSource,
    [
      {
        uid: "vps_local",
        name: "自建VPS",
        desc: "",
        proxies: sourceProxies,
      },
    ],
    mod.buildMergeScriptHelpers(),
  );

  assert.equal(proxies.length, 4);
  assert.deepEqual(
    Array.from(proxies, (p) => p.name),
    ["🇭🇰 自建VPS 01", "🇪🇸 自建VPS 01", "🇪🇸 自建VPS 02", "🇦🇪 自建VPS 01"],
  );
  assert.ok(proxies.every((p) => mod.isUdpSupportedProxy(p)));

  for (const proxy of proxies) {
    assert.equal(proxy.type, "vless");
    assert.equal(proxy.network, "tcp");
    assert.equal(proxy.flow, "xtls-rprx-vision");
    assert.equal(proxy["client-fingerprint"], "chrome");
    assert.ok(proxy["reality-opts"]);
    assert.equal(typeof proxy["reality-opts"]["public-key"], "string");
    assert.equal(proxy["reality-opts"]["short-id"], "");
  }

  const mergedYamlText = mod.buildMergedYamlVariant(targetYaml, proxies, {});
  const mergedConfig = jsYaml.load(mergedYamlText);

  const clashMain = vm.runInNewContext(`${clashScriptSource}\nmain;`, {
    console,
  });
  const enhanced = clashMain(mergedConfig);

  assert.ok(enhanced);
  const autoGroup = enhanced["proxy-groups"].find((g) => g.name === "Auto");
  const googleGroup = enhanced["proxy-groups"].find((g) => g.name === "Google");
  assert.ok(autoGroup);
  assert.ok(googleGroup);
  assert.deepEqual(Array.from(autoGroup.proxies), [
    "🇭🇰 自建VPS 01",
    "🇪🇸 自建VPS 01",
    "🇪🇸 自建VPS 02",
    "🇦🇪 自建VPS 01",
  ]);
  assert.deepEqual(Array.from(googleGroup.proxies), [
    "🇪🇸 自建VPS 01",
    "🇪🇸 自建VPS 02",
    "🇦🇪 自建VPS 01",
  ]);
  assert.equal(enhanced.proxies[1]["reality-opts"]["short-id"], "");
});

test("resolveActiveProfileVariantUid follows UDP filter mode and active companion variant", () => {
  const { mod } = loadProfileMerge();
  const primaryLocal = { uid: "primary_local", type: "local", name: "Local" };
  const runtimePrimary = {
    uid: "LRuntimeYaml",
    type: "local",
    name: "Imported runtime YAML",
  };
  const extraLocal = { uid: "vps_local", type: "local", name: "自建VPS" };
  const remoteItem = { uid: "sub_remote", type: "remote", name: "机场A" };

  // Primary Local <-> Local-All
  assert.equal(
    mod.resolveActiveProfileVariantUid(primaryLocal, {
      firstLocalUid: "primary_local",
      localAllUid: "local_all",
      udpFilterEnabled: true,
      currentUid: "primary_local",
    }),
    "primary_local",
  );
  assert.equal(
    mod.resolveActiveProfileVariantUid(primaryLocal, {
      firstLocalUid: "primary_local",
      localAllUid: "local_all",
      udpFilterEnabled: false,
      currentUid: "local_all",
    }),
    "local_all",
  );
  assert.equal(
    mod.resolveActiveProfileVariantUid(primaryLocal, {
      firstLocalUid: "primary_local",
      localAllUid: "local_all",
      udpFilterEnabled: false,
      currentUid: "other_uid",
    }),
    "local_all",
  );
  assert.equal(
    mod.resolveActiveProfileVariantUid(primaryLocal, {
      firstLocalUid: "primary_local",
      localAllUid: "local_all",
      udpFilterEnabled: true,
      currentUid: "local_all",
    }),
    "local_all",
  );
  assert.equal(
    mod.resolveActiveProfileVariantUid(primaryLocal, {
      firstLocalUid: "primary_local",
      localAllUid: undefined,
      udpFilterEnabled: false,
      currentUid: "primary_local",
    }),
    "primary_local",
  );

  // WebDAV runtime slot LRuntimeYaml <-> LRuntimeYamlAll
  assert.equal(
    mod.resolveActiveProfileVariantUid(runtimePrimary, {
      firstLocalUid: "primary_local",
      localAllUid: "local_all",
      runtimePrimaryUid: "LRuntimeYaml",
      runtimeAllUid: "LRuntimeYamlAll",
      udpFilterEnabled: true,
      currentUid: "LRuntimeYaml",
    }),
    "LRuntimeYaml",
  );
  assert.equal(
    mod.resolveActiveProfileVariantUid(runtimePrimary, {
      firstLocalUid: "primary_local",
      localAllUid: "local_all",
      runtimePrimaryUid: "LRuntimeYaml",
      runtimeAllUid: "LRuntimeYamlAll",
      udpFilterEnabled: false,
      currentUid: "LRuntimeYamlAll",
    }),
    "LRuntimeYamlAll",
  );
  assert.equal(
    mod.resolveActiveProfileVariantUid(runtimePrimary, {
      firstLocalUid: "primary_local",
      localAllUid: "local_all",
      runtimePrimaryUid: "LRuntimeYaml",
      runtimeAllUid: undefined,
      udpFilterEnabled: false,
      currentUid: "LRuntimeYaml",
    }),
    "LRuntimeYaml",
  );

  // Unrelated local / remote items always resolve to their own uid
  assert.equal(
    mod.resolveActiveProfileVariantUid(extraLocal, {
      firstLocalUid: "primary_local",
      localAllUid: "local_all",
      runtimePrimaryUid: "LRuntimeYaml",
      runtimeAllUid: "LRuntimeYamlAll",
      udpFilterEnabled: false,
      currentUid: "local_all",
    }),
    "vps_local",
  );
  assert.equal(
    mod.resolveActiveProfileVariantUid(remoteItem, {
      firstLocalUid: "primary_local",
      localAllUid: "local_all",
      runtimePrimaryUid: "LRuntimeYaml",
      runtimeAllUid: "LRuntimeYamlAll",
      udpFilterEnabled: false,
      currentUid: "local_all",
    }),
    "sub_remote",
  );
});

test("buildMergedYamlVariant applies strict GoogleNodeAllowlist and survives custom-clash-script with safe empty fallback", () => {
  const { mod, storage } = loadProfileMerge();
  const allowlistLoader = createLoader(
    {},
    { localStorage: storage, window: { localStorage: storage } },
  );
  const allowlistMod = allowlistLoader("src/services/google-node-allowlist.ts");

  const targetYaml = jsYaml.load(makeTargetBaseYaml());
  const clashScriptSource = fs.readFileSync(
    path.join(repoRoot, "config/custom-clash-script.js"),
    "utf8",
  );

  const proxies = [
    {
      name: "🇯🇵 机场A 01",
      type: "ss",
      server: "192.0.2.10",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_a",
    },
    {
      name: "🇺🇸 机场A 02",
      type: "ss",
      server: "192.0.2.11",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_a",
    },
    {
      name: "🇸🇬 机场A 03",
      type: "ss",
      server: "192.0.2.12",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_a",
    },
  ];

  // Only allow 🇯🇵 机场A 01 (tested OK); 🇺🇸 is blocked and 🇸🇬 is untested new node
  const allowlist = allowlistMod.buildGoogleNodeAllowlistFromNodes([
    {
      proxyName: "🇯🇵 机场A 01",
      fingerprint: allowlistMod.buildGoogleNodeFingerprint(proxies[0]),
    },
  ]);

  const yamlText = mod.buildMergedYamlVariant(
    targetYaml,
    proxies,
    {},
    allowlist,
  );
  const parsed = jsYaml.load(yamlText);
  const clashMain = vm.runInNewContext(`${clashScriptSource}\nmain;`, {
    console,
  });
  const enhanced = clashMain(parsed);

  const autoGroup = enhanced["proxy-groups"].find((g) => g.name === "Auto");
  const googleGroup = enhanced["proxy-groups"].find((g) => g.name === "Google");
  assert.deepEqual(Array.from(autoGroup.proxies), [
    "🇯🇵 机场A 01",
    "🇺🇸 机场A 02",
    "🇸🇬 机场A 03",
  ]);
  assert.deepEqual(Array.from(googleGroup.proxies), ["🇯🇵 机场A 01"]);

  // Safety fallback: if allowlist matches 0 nodes, fall back to region/subscription-filtered nodes instead of empty group
  const emptyMatchAllowlist = allowlistMod.buildGoogleNodeAllowlistFromNodes([
    { proxyName: "nonexistent", fingerprint: "ss|203.0.113.250:443" },
  ]);
  const defaultRegionFallbackYaml = jsYaml.load(
    mod.buildMergedYamlVariant(targetYaml, proxies, {}, emptyMatchAllowlist),
  );
  const defaultRegionFallbackGoogle = defaultRegionFallbackYaml[
    "proxy-groups"
  ].find((g) => g.name === "Google");
  assert.deepEqual(Array.from(defaultRegionFallbackGoogle.proxies), [
    "🇯🇵 机场A 01",
    "🇺🇸 机场A 02",
    "🇸🇬 机场A 03",
  ]);

  const allRegionsFallbackYaml = jsYaml.load(
    mod.buildMergedYamlVariant(targetYaml, proxies, {}, emptyMatchAllowlist, {
      Google: { mode: "all", flags: [] },
    }),
  );
  const allRegionsFallbackGoogle = allRegionsFallbackYaml["proxy-groups"].find(
    (g) => g.name === "Google",
  );
  assert.deepEqual(Array.from(allRegionsFallbackGoogle.proxies), [
    "🇯🇵 机场A 01",
    "🇺🇸 机场A 02",
    "🇸🇬 机场A 03",
  ]);
});

test("Google group strictly excludes unsupported Google/AI/Antigravity regions even under explicit overrides through custom-clash-script", () => {
  const { mod } = loadProfileMerge();
  const targetYaml = jsYaml.load(makeTargetBaseYaml());
  const clashScriptSource = fs.readFileSync(
    path.join(repoRoot, "config/custom-clash-script.js"),
    "utf8",
  );
  const clashMain = vm.runInNewContext(`${clashScriptSource}\nmain;`, {
    console,
  });

  const proxies = [
    {
      name: "🇨🇳➡️🇯🇵 沪日专线 01",
      type: "ss",
      server: "192.0.2.10",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_a",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "机场A",
    },
    {
      name: "🇹🇼 机场A 01",
      type: "ss",
      server: "192.0.2.11",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_a",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "机场A",
    },
    {
      name: "🇺🇸 机场A 01",
      type: "ss",
      server: "192.0.2.12",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_a",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "机场A",
    },
    {
      name: "🇭🇰 机场A 01",
      type: "ss",
      server: "192.0.2.13",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_a",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "机场A",
    },
    {
      name: "🇨🇺 机场A 01",
      type: "ss",
      server: "192.0.2.14",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_a",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "机场A",
    },
    {
      name: "🇲🇲 机场A 01",
      type: "ss",
      server: "192.0.2.15",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_a",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "机场A",
    },
    {
      name: "🇨🇳 机场A 01",
      type: "ss",
      server: "192.0.2.16",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_a",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "机场A",
    },
    {
      name: "古巴 机场A 02",
      type: "ss",
      server: "192.0.2.17",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_a",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "机场A",
    },
  ];

  // Default: Google keeps supported regions (including 🇨🇳➡️🇯🇵 transit) and excludes HK/CU/MM/CN
  const defaultMerged = jsYaml.load(
    mod.buildMergedYamlVariant(targetYaml, proxies, {}, null, {}),
  );
  const defaultEnhanced = clashMain(defaultMerged);
  const defaultGoogle = defaultEnhanced["proxy-groups"].find(
    (g) => g.name === "Google",
  );
  assert.deepEqual(Array.from(defaultGoogle.proxies), [
    "🇨🇳➡️🇯🇵 沪日专线 01",
    "🇹🇼 机场A 01",
    "🇺🇸 机场A 01",
  ]);

  // Custom allow with unsupported flags mixed in: unsupported flags are stripped and ignored
  const sanitizedRule = mod.resolveEffectiveGroupRegionRule("Google", {
    Google: { mode: "allow", flags: ["🇯🇵", "🇨🇺", "🇭🇰"] },
  });
  assert.equal(sanitizedRule?.mode, "allow");
  assert.deepEqual(Array.from(sanitizedRule?.flags ?? []), ["🇯🇵"]);
  assert.equal(
    mod.resolveEffectiveGroupRegionRule("Google", {
      Google: { mode: "allow", flags: ["🇨🇺", "🇭🇰"] },
    }),
    null,
  );
  assert.equal(
    mod.resolveEffectiveGroupRegionRule("Google", {
      Google: { mode: "exclude", flags: ["🇨🇳", "🇭🇰"] },
    }),
    null,
  );

  const customAllowMerged = jsYaml.load(
    mod.buildMergedYamlVariant(targetYaml, proxies, {}, null, {
      Google: { mode: "allow", flags: ["🇯🇵", "🇨🇺", "🇭🇰", "🇹🇼"] },
    }),
  );
  const customAllowEnhanced = clashMain(customAllowMerged);
  const customAllowGoogle = customAllowEnhanced["proxy-groups"].find(
    (g) => g.name === "Google",
  );
  assert.deepEqual(Array.from(customAllowGoogle.proxies), [
    "🇨🇳➡️🇯🇵 沪日专线 01",
    "🇹🇼 机场A 01",
  ]);

  // Explicit exclude of a supported region (e.g. 🇺🇸) still excludes built-in unsupported regions too
  const customExcludeMerged = jsYaml.load(
    mod.buildMergedYamlVariant(targetYaml, proxies, {}, null, {
      Google: { mode: "exclude", flags: ["🇺🇸"] },
    }),
  );
  const customExcludeEnhanced = clashMain(customExcludeMerged);
  const customExcludeGoogle = customExcludeEnhanced["proxy-groups"].find(
    (g) => g.name === "Google",
  );
  assert.deepEqual(Array.from(customExcludeGoogle.proxies), [
    "🇨🇳➡️🇯🇵 沪日专线 01",
    "🇹🇼 机场A 01",
  ]);

  // Explicit all-regions override: built-in unsupported regions remain excluded
  const allMerged = jsYaml.load(
    mod.buildMergedYamlVariant(targetYaml, proxies, {}, null, {
      Google: { mode: "all", flags: [] },
    }),
  );
  const allEnhanced = clashMain(allMerged);
  const allGoogle = allEnhanced["proxy-groups"].find(
    (g) => g.name === "Google",
  );
  assert.deepEqual(Array.from(allGoogle.proxies), [
    "🇨🇳➡️🇯🇵 沪日专线 01",
    "🇹🇼 机场A 01",
    "🇺🇸 机场A 01",
  ]);
});

test("Download and Download-Auto groups use ✅ subscription + overseas default, support overrides, and place rules in Scheme B order", () => {
  const { mod } = loadProfileMerge();
  const targetYaml = jsYaml.load(makeTargetBaseYaml());
  const clashScriptSource = fs.readFileSync(
    path.join(repoRoot, "config/custom-clash-script.js"),
    "utf8",
  );
  const clashMain = vm.runInNewContext(`${clashScriptSource}\nmain;`, {
    console,
  });

  const proxies = [
    {
      name: "🇨🇳 ✅ 01",
      type: "ss",
      server: "192.0.2.20",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_dl",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "✅",
    },
    {
      name: "🇭🇰 ✅ 01",
      type: "ss",
      server: "192.0.2.21",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_dl",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "✅",
    },
    {
      name: "🇯🇵 主力 01",
      type: "ss",
      server: "192.0.2.22",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_main",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "主力",
    },
    {
      name: "🇺🇸 备用 01",
      type: "ss",
      server: "192.0.2.23",
      port: 443,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_backup",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "备用",
    },
  ];

  // Default: Download-Auto picks ✅ subscription excluding 🇨🇳 with trailing Auto fallback; Download select has [Download-Auto, Auto]
  const defaultMerged = jsYaml.load(
    mod.buildMergedYamlVariant(targetYaml, proxies, {}, null, {}),
  );
  const defaultEnhanced = clashMain(defaultMerged);
  const downloadGroup = defaultEnhanced["proxy-groups"].find(
    (g) => g.name === "Download",
  );
  const downloadAutoGroup = defaultEnhanced["proxy-groups"].find(
    (g) => g.name === "Download-Auto",
  );
  assert.equal(downloadGroup.type, "select");
  assert.deepEqual(Array.from(downloadGroup.proxies), [
    "Download-Auto",
    "Auto",
  ]);
  assert.equal(downloadAutoGroup.type, "fallback");
  assert.equal(downloadAutoGroup.timeout, 1500);
  assert.equal(downloadAutoGroup.lazy, true);
  assert.deepEqual(Array.from(downloadAutoGroup.proxies), ["🇭🇰 ✅ 01", "Auto"]);

  // Explicit override: __all__: true + custom region allow 🇺🇸
  const overrideMerged = jsYaml.load(
    mod.buildMergedYamlVariant(
      targetYaml,
      proxies,
      { "Download-Auto": { __all__: true } },
      null,
      { "Download-Auto": { mode: "allow", flags: ["🇺🇸"] } },
    ),
  );
  const overrideEnhanced = clashMain(overrideMerged);
  const overrideDownloadAuto = overrideEnhanced["proxy-groups"].find(
    (g) => g.name === "Download-Auto",
  );
  assert.deepEqual(Array.from(overrideDownloadAuto.proxies), ["🇺🇸 备用 01", "Auto"]);

  // Verify Scheme B RULE_PIPELINE order & rule-providers
  assert.ok(defaultEnhanced["rule-providers"]["c-dl"]);
  assert.ok(defaultEnhanced["rule-providers"].telegram);
  assert.ok(defaultEnhanced["rule-providers"].telegramip);
  assert.ok(defaultEnhanced["rule-providers"].container);

  const rules = Array.from(defaultEnhanced.rules);
  const idxPrivateIp = rules.indexOf("RULE-SET,privateip,Direct,no-resolve");
  const idxCProcRej = rules.indexOf("RULE-SET,c-proc-rej,REJECT");
  const idxContainer = rules.indexOf("RULE-SET,container,Download");
  const idxGoogle = rules.indexOf("RULE-SET,google,Google");
  const idxCDir = rules.indexOf("RULE-SET,c-dir,Direct");
  const idxCDl = rules.indexOf("RULE-SET,c-dl,Download");
  const idxTelegram = rules.indexOf("RULE-SET,telegram,Download");
  const idxTelegramIp = rules.indexOf("RULE-SET,telegramip,Download,no-resolve");
  const idxAi = rules.indexOf("RULE-SET,ai,Google");
  const idxCnIp = rules.indexOf("RULE-SET,cnip,Direct,no-resolve");
  const idxMatch = rules.indexOf("MATCH,Final");

  assert.ok(idxPrivateIp >= 0 && idxCProcRej > idxPrivateIp);
  assert.ok(idxContainer >= 0 && idxGoogle > idxContainer && idxCDir > idxGoogle);
  assert.ok(idxCDl > idxCDir && idxTelegram > idxCDl && idxTelegramIp > idxTelegram);
  assert.ok(idxAi > idxTelegramIp);
  assert.ok(idxCnIp > idxAi && idxMatch > idxCnIp);
});

test("Download-Auto bypasses UDP filter and keeps non-UDP nodes while Auto and Google stay UDP-only", () => {
  const { mod } = loadProfileMerge();
  const targetYaml = jsYaml.load(makeTargetBaseYaml());
  const clashScriptSource = fs.readFileSync(
    path.join(repoRoot, "config/custom-clash-script.js"),
    "utf8",
  );
  const clashMain = vm.runInNewContext(`${clashScriptSource}\nmain;`, {
    console,
  });

  const allProxies = [
    {
      name: "🇯🇵 主力 01",
      type: "ss",
      server: "192.0.2.30",
      port: 443,
      udp: true,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_main",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "主力",
    },
    {
      name: "🇭🇰 ✅ 01",
      type: "ss",
      server: "192.0.2.31",
      port: 443,
      udp: false,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_dl",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "✅",
    },
    {
      name: "🇺🇸 ✅ 02",
      type: "http",
      server: "192.0.2.32",
      port: 8080,
      [mod.MERGE_SOURCE_UID_SYMBOL]: "sub_dl",
      [mod.MERGE_SOURCE_NAME_SYMBOL]: "✅",
    },
  ];
  const udpOnlyProxies = allProxies.filter(mod.isUdpSupportedProxy);
  assert.deepEqual(
    udpOnlyProxies.map((p) => p.name),
    ["🇯🇵 主力 01"],
  );

  const mergedYaml = jsYaml.load(
    mod.buildMergedYamlVariant(
      targetYaml,
      udpOnlyProxies,
      {},
      null,
      {},
      allProxies,
    ),
  );
  const enhanced = clashMain(mergedYaml);

  const autoGroup = enhanced["proxy-groups"].find((g) => g.name === "Auto");
  const googleGroup = enhanced["proxy-groups"].find((g) => g.name === "Google");
  const downloadAutoGroup = enhanced["proxy-groups"].find(
    (g) => g.name === "Download-Auto",
  );

  assert.deepEqual(Array.from(autoGroup.proxies), ["🇯🇵 主力 01"]);
  assert.deepEqual(Array.from(googleGroup.proxies), ["🇯🇵 主力 01"]);
  assert.deepEqual(Array.from(downloadAutoGroup.proxies), [
    "🇭🇰 ✅ 01",
    "🇺🇸 ✅ 02",
    "Auto",
  ]);

  const byName = Object.fromEntries(enhanced.proxies.map((p) => [p.name, p]));
  assert.equal(byName["🇯🇵 主力 01"].udp, true);
  assert.equal(byName["🇭🇰 ✅ 01"].udp, false);
  assert.ok(byName["🇺🇸 ✅ 02"]);
});

test("syncCompanionTemplateEditsToPrimary syncs non-proxies template edits from Local-All back to primary Local", async () => {
  const files = {
    local_primary: `mode: rule
rules:
  - MATCH,Auto
proxies:
  - name: "🇯🇵 UDP"
    type: ss
    server: 192.0.2.1
    port: 443
    udp: true
`,
  };
  const saved = {};
  const mod = createLoader(
    {
      "js-yaml": { default: jsYaml, ...jsYaml },
      "@/services/cmds": {
        readProfileFile: async (uid) => files[uid],
        saveProfileFile: async (uid, content) => {
          saved[uid] = content;
        },
        getProfiles: async () => ({ items: [] }),
        createProfile: async () => {},
        deleteProfile: async () => {},
        enhanceProfiles: async () => {},
        exportRuntimeYamlWebdav: async () => {},
        getVergeConfig: async () => ({}),
        patchProfile: async () => {},
        patchProfilesConfig: async () => {},
      },
      "@/services/notice-service": {
        showNotice: { info: () => {}, success: () => {}, error: () => {} },
      },
      "@/services/proxy-connectivity-stats": {
        buildConnectivityScoreContext: () => ({ priorDelayMs: 400, scoreFor: () => 0.5 }),
      },
      "@/utils/debug": { debugLog: () => {} },
      swr: { mutate: async () => {} },
      "@tauri-apps/api/core": { invoke: async () => null },
    },
    { window: {}, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } },
  )("src/services/profile-merge.ts");

  const editedAll = `mode: rule
rules:
  - DOMAIN-SUFFIX,example.com,Direct
  - MATCH,Auto
proxies:
  - name: "🇺🇸 TCP-Only"
    type: http
    server: 192.0.2.2
    port: 8080
`;
  const ok = await mod.syncCompanionTemplateEditsToPrimary(
    "local_primary",
    editedAll,
  );
  assert.equal(ok, true);
  const parsedPrimary = jsYaml.load(saved.local_primary);
  assert.deepEqual(parsedPrimary.rules, [
    "DOMAIN-SUFFIX,example.com,Direct",
    "MATCH,Auto",
  ]);
  assert.deepEqual(
    parsedPrimary.proxies.map((p) => p.name),
    ["🇯🇵 UDP"],
  );
});

test("syncCompanionTemplateEditsToPrimary strips dangling non-UDP proxy references from proxy-groups", async () => {
  const files = {
    local_primary: `mode: rule
proxies:
  - name: "🇯🇵 UDP"
    type: ss
    server: 192.0.2.1
    port: 443
    udp: true
proxy-groups:
  - name: Auto
    type: fallback
    proxies:
      - "🇯🇵 UDP"
rules:
  - MATCH,Auto
`,
  };
  const saved = {};
  const mod = createLoader(
    {
      "js-yaml": { default: jsYaml, ...jsYaml },
      "@/services/cmds": {
        readProfileFile: async (uid) => files[uid],
        saveProfileFile: async (uid, content) => {
          saved[uid] = content;
        },
        getProfiles: async () => ({ items: [] }),
        createProfile: async () => {},
        deleteProfile: async () => {},
        enhanceProfiles: async () => {},
        exportRuntimeYamlWebdav: async () => {},
        getVergeConfig: async () => ({}),
        patchProfile: async () => {},
        patchProfilesConfig: async () => {},
      },
      "@/services/notice-service": {
        showNotice: { info: () => {}, success: () => {}, error: () => {} },
      },
      "@/services/proxy-connectivity-stats": {
        buildConnectivityScoreContext: () => ({ priorDelayMs: 400, scoreFor: () => 0.5 }),
      },
      "@/utils/debug": { debugLog: () => {} },
      swr: { mutate: async () => {} },
      "@tauri-apps/api/core": { invoke: async () => null },
    },
    { window: {}, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } },
  )("src/services/profile-merge.ts");

  const editedAll = `mode: rule
proxies:
  - name: "🇯🇵 UDP"
    type: ss
    server: 192.0.2.1
    port: 443
    udp: true
  - name: "🇺🇸 TCP-Only"
    type: http
    server: 192.0.2.2
    port: 8080
proxy-groups:
  - name: CustomUserOrder
    type: select
    proxies:
      - Auto
      - "🇺🇸 TCP-Only"
      - DIRECT
  - name: Auto
    type: fallback
    proxies:
      - "🇯🇵 UDP"
      - "🇺🇸 TCP-Only"
  - name: OnlyNonUdp
    type: select
    proxies:
      - "🇺🇸 TCP-Only"
rules:
  - DOMAIN-SUFFIX,example.com,CustomUserOrder
  - MATCH,Auto
`;

  const ok = await mod.syncCompanionTemplateEditsToPrimary(
    "local_primary",
    editedAll,
  );
  assert.equal(ok, true);

  const parsedPrimary = jsYaml.load(saved.local_primary);
  const validNames = new Set([
    "DIRECT",
    "REJECT",
    "REJECT-DROP",
    "PASS",
    "COMPATIBLE",
    ...parsedPrimary.proxies.map((p) => p.name),
    ...parsedPrimary["proxy-groups"].map((g) => g.name),
  ]);

  for (const group of parsedPrimary["proxy-groups"]) {
    assert.ok(Array.isArray(group.proxies) && group.proxies.length > 0);
    for (const refName of group.proxies) {
      assert.ok(
        validNames.has(refName),
        `Dangling proxy reference ${refName} in group ${group.name}`,
      );
    }
  }

  assert.deepEqual(
    parsedPrimary["proxy-groups"].map((g) => g.name),
    ["CustomUserOrder", "Auto", "OnlyNonUdp"],
  );
  assert.deepEqual(Array.from(parsedPrimary["proxy-groups"][0].proxies), [
    "Auto",
    "DIRECT",
  ]);
  assert.deepEqual(Array.from(parsedPrimary["proxy-groups"][1].proxies), [
    "🇯🇵 UDP",
  ]);
  assert.deepEqual(Array.from(parsedPrimary["proxy-groups"][2].proxies), [
    "DIRECT",
  ]);
});

test("custom-clash-script preserves proxy-providers use backing without hijacking Auto or Google to DIRECT", () => {
  const scriptCode = fs.readFileSync(
    path.join(repoRoot, "config/custom-clash-script.js"),
    "utf8",
  );
  const clashMain = vm.runInNewContext(`${scriptCode}\nmain;`, { console });
  const providerConfig = {
    "proxy-providers": {
      ProviderA: {
        type: "http",
        url: "https://example.com/sub.yaml",
        path: "./providers/a.yaml",
      },
    },
    "proxy-groups": [
      { name: "🚀 节点选择", type: "select", use: ["ProviderA"] },
      { name: "🎯 全球直连", type: "select", proxies: ["DIRECT"] },
      { name: "🐟 漏网之鱼", type: "select", proxies: ["🚀 节点选择", "DIRECT"] },
    ],
    rules: ["MATCH,🐟 漏网之鱼"],
  };
  const out = clashMain(providerConfig);
  const autoGroup = out["proxy-groups"].find((g) => g.name === "Auto");
  const googleGroup = out["proxy-groups"].find((g) => g.name === "Google");
  assert.ok(autoGroup, "Auto group must exist");
  assert.deepEqual(Array.from(autoGroup.use ?? []), ["ProviderA"]);
  assert.equal(
    autoGroup.proxies,
    undefined,
    "Provider-backed Auto must not inject DIRECT at index 0",
  );
  assert.deepEqual(Array.from(googleGroup.use ?? []), ["ProviderA"]);
  assert.equal(googleGroup.proxies, undefined);
  assert.ok(
    typeof googleGroup["exclude-filter"] === "string" &&
      googleGroup["exclude-filter"].includes("🇭🇰"),
    "Provider-backed Google group must attach unsupported-region exclude-filter",
  );
});

test("custom-clash-script drops DustinWin, staggers all 30 providers uniquely, and migrates legacy fake-ip-filter & nameserver-policy", () => {
  const scriptCode = fs.readFileSync(
    path.join(repoRoot, "config/custom-clash-script.js"),
    "utf8",
  );
  const clashMain = vm.runInNewContext(`${scriptCode}\nmain;`, { console });
  const input = {
    dns: {
      "fake-ip-filter": [
        "RULE-SET,fakeip-filter,real-ip",
        "RULE-SET,c-real-ip-kw,real-ip",
        "RULE-SET,private,real-ip",
        "MATCH,fake-ip",
      ],
      "nameserver-policy": {
        "rule-set:c-pxy,google": ["https://1.1.1.1/dns-query"],
        "rule-set:cn,fakeip-filter,private": ["https://223.5.5.5/dns-query#DIRECT"],
        "rule-set:fakeip-filter": ["https://223.5.5.5/dns-query#DIRECT"],
      },
    },
    proxies: [{ name: "🇯🇵 Test 01", type: "ss", server: "192.0.2.1", port: 443, udp: true }],
    "proxy-groups": [
      { name: "🚀 节点选择", type: "select", proxies: ["🇯🇵 Test 01"] },
      { name: "🎯 全球直连", type: "select", proxies: ["DIRECT"] },
      { name: "🐟 漏网之鱼", type: "select", proxies: ["🚀 节点选择", "DIRECT"] },
    ],
    rules: ["MATCH,🐟 漏网之鱼"],
  };

  const out = clashMain(input);
  const providers = out["rule-providers"];
  const names = Object.keys(providers);
  assert.equal(names.length, 30);
  assert.ok(!providers["fakeip-filter"]);
  assert.ok(!providers.applications);
  assert.ok(providers.ntp && providers.stun && providers.cn && providers.cnip && providers.ads && providers.trackerslist);

  const intervals = new Set();
  for (const [name, cfg] of Object.entries(providers)) {
    assert.ok(
      !/dustinwin/i.test(cfg.url),
      `Provider ${name} still references DustinWin: ${cfg.url}`,
    );
    assert.ok(
      !intervals.has(cfg.interval),
      `Duplicate interval ${cfg.interval} on provider ${name}`,
    );
    intervals.add(cfg.interval);
  }

  const migratedFilter = Array.from(out.dns["fake-ip-filter"]);
  assert.ok(!migratedFilter.includes("RULE-SET,fakeip-filter,real-ip"));
  assert.ok(!migratedFilter.includes("RULE-SET,c-real-ip-kw,real-ip"));
  assert.equal(migratedFilter.filter((r) => r === "RULE-SET,private,real-ip").length, 1);
  assert.ok(migratedFilter.includes("RULE-SET,ntp,real-ip"));
  assert.ok(migratedFilter.includes("RULE-SET,stun,real-ip"));
  assert.ok(migratedFilter.includes("DOMAIN-WILDCARD,time.*.com,real-ip"));
  assert.ok(migratedFilter.includes("DOMAIN-KEYWORD,steamcloud,real-ip"));

  const policyKeys = Object.keys(out.dns["nameserver-policy"]);
  assert.deepEqual(policyKeys, ["rule-set:c-pxy,google", "rule-set:cn,private"]);
});

test("runDefaultMerge prioritizes exit flag, falls back to English region names, and filters all 13 info-node keywords", () => {
  const { mod } = loadProfileMerge();
  const helpers = mod.buildMergeScriptHelpers();
  const merged = mod.runDefaultMerge(
    [
      {
        uid: "sub1",
        name: "机场",
        desc: "",
        proxies: [
          { name: "🇨🇳➡️🇯🇵 深圳-东京", type: "ss", server: "192.0.2.1", port: 443 },
          { name: "Tokyo Premium 01", type: "ss", server: "192.0.2.2", port: 443 },
          { name: "距离下次重置 10 天", type: "ss", server: "192.0.2.3", port: 443 },
          { name: "最新官网 example.com", type: "ss", server: "192.0.2.4", port: 443 },
          { name: "防失联备用地址", type: "ss", server: "192.0.2.5", port: 443 },
          { name: "到期时间 2099-01-01", type: "ss", server: "192.0.2.6", port: 443 },
          { name: "Unknown Region X", type: "ss", server: "192.0.2.7", port: 443 },
        ],
      },
    ],
    helpers,
  );
  assert.deepEqual(
    Array.from(merged, (p) => p.name),
    ["🇯🇵 机场 01", "🇯🇵 机场 02"],
  );
});
