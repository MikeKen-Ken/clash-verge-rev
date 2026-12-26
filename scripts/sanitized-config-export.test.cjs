const assert = require("node:assert/strict");
const test = require("node:test");
const YAML = require("js-yaml");
const createLoader = require("./helpers/load-typescript.cjs");

function loadModule() {
  return createLoader(
    {
      "js-yaml": { default: YAML },
    },
    { URL, URLSearchParams },
  )("src/utils/sanitized-config-export.ts");
}

test("sanitizes top-level secrets, nested proxy credentials, Tailscale auth-key, proxy-providers, and rule-providers while keeping topology", () => {
  const { sanitizeConfigForShare, SUBSCRIPTION_URL_PLACEHOLDER } = loadModule();
  const inputYaml = `
mixed-port: 7890
secret: super-secret-controller-key
authentication:
  - user:pass123
external-controller-tls: 0.0.0.0:9443
tls:
  certificate: ./cert.pem
  private-key: ./key.pem
dns:
  enable: true
  enhanced-mode: fake-ip
  nameserver:
    - https://dns.google/dns-query
tun:
  enable: true
  stack: mixed
sniffer:
  enable: true
proxies:
  - name: JP-REALITY
    type: vless
    server: 198.51.100.10
    port: 443
    uuid: 11111111-2222-3333-4444-555555555555
    tls: true
    sni: example.sni.test
    client-fingerprint: chrome
    public-key: pubkey-value
    short-id: abcd1234
    headers:
      Host: hidden.host.test
    ws-opts:
      path: /secret-ws
      headers:
        Host: hidden.ws.test
    grpc-opts:
      grpc-service-name: secret-grpc
    ech-opts:
      enable: true
      config: secret-ech
    obfs-password: secret-obfs
    psk: secret-psk
    username: hidden-user
    password: secret-password
    token: secret-token
    private-key: secret-priv
  - name: TS-EXIT
    type: tailscale
    auth-key: tskey-auth-super-secret
    control-url: https://headscale.example.com
    hostname: my-laptop
  - name: CLEAN-SLOT
    type: direct
proxy-providers:
  subA:
    type: http
    url: https://sub.example.com/api/v1/subscribe?token=my-sub-token
    interval: 3600
    path: ./proxy_providers/subA.yaml
    header:
      User-Agent:
        - SecretUA
      Authorization:
        - Bearer secret-bearer
    override:
      additional-prefix: "A-"
      headers:
        X-Auth: secret
    payload:
      - name: INLINE-1
        type: ss
        server: 203.0.113.5
        port: 8388
        password: inline-password
rule-providers:
  publicRules:
    type: http
    behavior: domain
    url: https://raw.githubusercontent.com/example/rules/main/list.yaml?format=yaml
    path: ./rules/public.yaml
  privateRules:
    type: http
    behavior: classical
    url: https://alice:s3cr3t@rules.example.com/private.yaml?token=tok123&api_key=k456&auth=a789&password=p000&secret=sec1&branch=main
    path: ./rules/private.yaml
    header:
      Authorization:
        - Bearer rule-secret
listeners:
  - name: mixed-in
    type: mixed
    port: 7891
    users:
      - username: u1
        password: p1
proxy-groups:
  - name: Proxy
    type: select
    proxies:
      - JP-REALITY
      - TS-EXIT
      - DIRECT
rules:
  - DOMAIN-SUFFIX,openai.com,Proxy
  - MATCH,DIRECT
`;

  const inputObj = YAML.load(inputYaml);
  const snapshotBefore = JSON.stringify(inputObj);
  const result = sanitizeConfigForShare(inputObj);

  // Must not mutate caller input object
  assert.equal(JSON.stringify(inputObj), snapshotBefore);

  // Must not leak any sensitive strings in output YAML
  const leakedTokens = [
    "super-secret-controller-key",
    "pass123",
    "cert.pem",
    "key.pem",
    "198.51.100.10",
    "11111111-2222-3333-4444-555555555555",
    "example.sni.test",
    "pubkey-value",
    "abcd1234",
    "hidden.host.test",
    "/secret-ws",
    "hidden.ws.test",
    "secret-grpc",
    "secret-ech",
    "secret-obfs",
    "secret-psk",
    "hidden-user",
    "secret-password",
    "secret-token",
    "secret-priv",
    "tskey-auth-super-secret",
    "headscale.example.com",
    "my-laptop",
    "my-sub-token",
    "SecretUA",
    "secret-bearer",
    "X-Auth",
    "203.0.113.5",
    "inline-password",
    "alice",
    "s3cr3t",
    "tok123",
    "k456",
    "a789",
    "p000",
    "sec1",
    "rule-secret",
    "u1",
    "p1",
    "<",
    ">",
  ];
  for (const token of leakedTokens) {
    assert.equal(
      result.yaml.includes(token),
      false,
      `Output YAML must not contain sensitive token: ${token}`,
    );
  }

  const parsed = YAML.load(result.yaml);
  assert.equal(parsed.secret, undefined);
  assert.equal(parsed.authentication, undefined);
  assert.equal(parsed["external-controller-tls"], undefined);
  assert.equal(parsed.tls, undefined);

  assert.deepEqual(parsed.proxies, [
    { name: "JP-REALITY", type: "vless" },
    { name: "TS-EXIT", type: "tailscale" },
    { name: "CLEAN-SLOT", type: "direct" },
  ]);

  assert.equal(parsed["proxy-providers"].subA.url, SUBSCRIPTION_URL_PLACEHOLDER);
  assert.equal(parsed["proxy-providers"].subA.header, undefined);
  assert.equal(parsed["proxy-providers"].subA.override.headers, undefined);
  assert.equal(parsed["proxy-providers"].subA.override["additional-prefix"], "A-");
  assert.deepEqual(parsed["proxy-providers"].subA.payload, [
    { name: "INLINE-1", type: "ss" },
  ]);

  assert.equal(
    parsed["rule-providers"].publicRules.url,
    "https://raw.githubusercontent.com/example/rules/main/list.yaml?format=yaml",
  );
  const redactedPrivateUrl = new URL(parsed["rule-providers"].privateRules.url);
  assert.equal(redactedPrivateUrl.username, "REDACTED");
  assert.equal(redactedPrivateUrl.password, "REDACTED");
  assert.equal(redactedPrivateUrl.searchParams.get("token"), "REDACTED");
  assert.equal(redactedPrivateUrl.searchParams.get("api_key"), "REDACTED");
  assert.equal(redactedPrivateUrl.searchParams.get("auth"), "REDACTED");
  assert.equal(redactedPrivateUrl.searchParams.get("password"), "REDACTED");
  assert.equal(redactedPrivateUrl.searchParams.get("secret"), "REDACTED");
  assert.equal(redactedPrivateUrl.searchParams.get("branch"), "main");
  assert.equal(parsed["rule-providers"].privateRules.header, undefined);

  assert.equal(parsed.listeners[0].users, undefined);
  assert.equal(parsed.listeners[0].port, 7891);

  // Preserved topology
  assert.deepEqual(parsed.dns, inputObj.dns);
  assert.deepEqual(parsed.tun, inputObj.tun);
  assert.deepEqual(parsed.sniffer, inputObj.sniffer);
  assert.deepEqual(parsed["proxy-groups"], inputObj["proxy-groups"]);
  assert.deepEqual(parsed.rules, inputObj.rules);

  assert.deepEqual(JSON.parse(JSON.stringify(result.summary)), {
    redactedProxyCount: 3, // JP-REALITY, TS-EXIT, INLINE-1
    redactedProviderCount: 1,
    redactedTopLevelKeys: [
      "secret",
      "authentication",
      "external-controller-tls",
      "tls",
    ],
    redactedRuleProviderUrls: 1,
  });
});

test("stripProxies option removes proxies list completely and counts all removed nodes", () => {
  const { sanitizeConfigForShare } = loadModule();
  const yamlInput = `
proxies:
  - name: Node-1
    type: ss
    server: 198.51.100.1
    password: abc
  - name: Node-2
    type: direct
proxy-providers:
  inlineSub:
    type: inline
    payload:
      - name: Inline-Node
        type: trojan
        password: xyz
proxy-groups:
  - name: Auto
    type: url-test
    proxies:
      - Node-1
rules:
  - MATCH,Auto
`;
  const result = sanitizeConfigForShare(yamlInput, { stripProxies: true });
  const parsed = YAML.load(result.yaml);
  assert.equal(parsed.proxies, undefined);
  assert.equal(parsed["proxy-providers"].inlineSub.payload, undefined);
  assert.equal(result.summary.redactedProxyCount, 3);
  assert.equal(result.summary.redactedProviderCount, 1);
  assert.deepEqual(parsed["proxy-groups"], [{ name: "Auto", type: "url-test", proxies: ["Node-1"] }]);
  assert.deepEqual(parsed.rules, ["MATCH,Auto"]);
});

test("rejects non-object YAML and preserves public rule-provider URLs with benign params", () => {
  const { sanitizeConfigForShare, redactRuleProviderUrl } = loadModule();
  assert.throws(() => sanitizeConfigForShare("- just\n- a\n- list\n"));
  assert.throws(() => sanitizeConfigForShare("null"));

  const benign = redactRuleProviderUrl(
    "https://example.com/rules.yaml?author=dev&keyboard=us&version=2",
  );
  assert.equal(benign.changed, false);
  assert.equal(
    benign.url,
    "https://example.com/rules.yaml?author=dev&keyboard=us&version=2",
  );

  // Fallback for non-standard URL string with query credentials
  const fallback = redactRuleProviderUrl(
    "https://user:pass@example.com/bad url/rules.yaml?token=secret123&ok=1",
  );
  assert.equal(fallback.changed, true);
  assert.equal(fallback.url.includes("pass"), false);
  assert.equal(fallback.url.includes("secret123"), false);
  assert.equal(fallback.url.includes("ok=1"), true);
});

test("strips local provider paths and redacts DNS DoH URL credentials", () => {
  const { sanitizeConfigForShare } = loadModule();
  const yamlInput = `
dns:
  enable: true
  nameserver:
    - https://user:secret@dns.example.com/dns-query?token=dnstok123&edns=0
  nameserver-policy:
    "rule-set:c-pxy":
      - https://doh.example.com/query?api_key=key456
proxy-providers:
  sub:
    type: http
    url: https://sub.example.com/a
    path: C:\\Users\\Alice\\AppData\\Roaming\\clash\\sub.yaml
rule-providers:
  rules:
    type: http
    url: https://raw.githubusercontent.com/org/repo/main/a.yaml
    path: /Users/alice/.config/clash/rules/a.yaml
`;
  const result = sanitizeConfigForShare(yamlInput);
  assert.equal(result.yaml.includes("Alice"), false);
  assert.equal(result.yaml.includes("/Users/alice"), false);
  assert.equal(result.yaml.includes("secret@"), false);
  assert.equal(result.yaml.includes("dnstok123"), false);
  assert.equal(result.yaml.includes("key456"), false);

  const parsed = YAML.load(result.yaml);
  assert.equal(parsed["proxy-providers"].sub.path, undefined);
  assert.equal(parsed["rule-providers"].rules.path, undefined);
  assert.equal(
    parsed.dns.nameserver[0],
    "https://REDACTED:REDACTED@dns.example.com/dns-query?edns=0&token=REDACTED",
  );
  assert.equal(
    parsed.dns["nameserver-policy"]["rule-set:c-pxy"][0],
    "https://doh.example.com/query?api_key=REDACTED",
  );
  assert.equal(result.summary.redactedRuleProviderUrls, 2);
});
