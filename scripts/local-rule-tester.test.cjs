const assert = require("node:assert/strict");
const test = require("node:test");
const YAML = require("js-yaml");
const createLoader = require("./helpers/load-typescript.cjs");

const plain = (value) => JSON.parse(JSON.stringify(value));

function loadModule() {
  return createLoader({
    "js-yaml": { default: YAML },
  })("src/utils/local-rule-tester.ts");
}

test("matches all domain rule types with accurate case-insensitivity and boundary handling", () => {
  const { evaluateLocalRules } = loadModule();
  const rules = [
    "# comment line",
    "DOMAIN,exact.example.com,ExactGroup",
    "DOMAIN-SUFFIX,google.com,Google",
    "DOMAIN-KEYWORD,openai,AI",
    "DOMAIN-WILDCARD,api-*.svc.?.local,Wildcard",
    "DOMAIN-REGEX,^edge-[0-9]{1,3}\\.cdn\\.test$,RegexGroup",
    "MATCH,Final",
  ];

  assert.deepEqual(
    plain(evaluateLocalRules(rules, { host: "EXACT.EXAMPLE.COM." })),
    {
      matched: true,
      line: 2,
      rule: "DOMAIN,exact.example.com,ExactGroup",
      type: "DOMAIN",
      target: "ExactGroup",
      noResolve: false,
      skippedExternalRules: [],
      warning: null,
    },
  );

  const suffixHit = evaluateLocalRules(rules, { host: "mail.google.com" });
  assert.equal(suffixHit.line, 3);
  assert.equal(suffixHit.target, "Google");

  // Must not match evilgoogle.com
  const suffixMiss = evaluateLocalRules(rules, { host: "evilgoogle.com" });
  assert.equal(suffixMiss.line, 7);
  assert.equal(suffixMiss.target, "Final");

  const kwHit = evaluateLocalRules(rules, { host: "chat.openai.com" });
  assert.equal(kwHit.line, 4);
  assert.equal(kwHit.target, "AI");

  const wildcardHit = evaluateLocalRules(rules, { host: "api-v2.region.svc.a.local" });
  assert.equal(wildcardHit.line, 5);
  assert.equal(wildcardHit.target, "Wildcard");

  const wildcardMiss = evaluateLocalRules(rules, { host: "api-v2.svc.ab.local" });
  assert.equal(wildcardMiss.line, 7);

  const regexHit = evaluateLocalRules(rules, { host: "edge-12.cdn.test" });
  assert.equal(regexHit.line, 6);
  assert.equal(regexHit.target, "RegexGroup");
});

test("matches IPv4 and IPv6 CIDR rules with real bitmask math and tracks no-resolve", () => {
  const { evaluateLocalRules } = loadModule();
  const rules = [
    "IP-CIDR,192.168.10.0/24,LAN,no-resolve",
    "IP-CIDR,10.0.0.0/8,Private",
    "IP-CIDR6,2001:db8:abcd::/48,IPv6Group,no-resolve",
    "IP-CIDR6,::ffff:198.51.100.0/120,MappedV6",
    "IP-CIDR,0.0.0.0/0,AnyV4",
  ];

  const v4Hit = evaluateLocalRules(rules, { ip: "192.168.10.42" });
  assert.equal(v4Hit.line, 1);
  assert.equal(v4Hit.type, "IP-CIDR");
  assert.equal(v4Hit.target, "LAN");
  assert.equal(v4Hit.noResolve, true);

  const v4Other = evaluateLocalRules(rules, { ip: "192.168.11.42" });
  assert.equal(v4Other.line, 5);
  assert.equal(v4Other.target, "AnyV4");

  const v6Hit = evaluateLocalRules(rules, { ip: "[2001:0DB8:ABCD:1234::1]" });
  assert.equal(v6Hit.line, 3);
  assert.equal(v6Hit.type, "IP-CIDR6");
  assert.equal(v6Hit.target, "IPv6Group");
  assert.equal(v6Hit.noResolve, true);

  const v6Mapped = evaluateLocalRules(rules, { ip: "::ffff:198.51.100.88" });
  assert.equal(v6Mapped.line, 4);
  assert.equal(v6Mapped.target, "MappedV6");

  // Invalid IP must not match /0
  const invalidIp = evaluateLocalRules(rules, { ip: "999.1.1.1" });
  assert.equal(invalidIp.matched, false);
});

test("matches DST-PORT, SRC-PORT, NETWORK, PROCESS-NAME, and PROCESS-PATH", () => {
  const { evaluateLocalRules } = loadModule();
  const rules = [
    "DST-PORT,80/443/8000-8080,WebPorts",
    "SRC-PORT,50000-50010,HighSrc",
    "NETWORK,udp,UdpGroup",
    "PROCESS-NAME,chrome.exe,Browser",
    "PROCESS-PATH,C:\\Program Files\\App\\worker.exe,Worker",
    "PROCESS-PATH,/usr/bin/curl,CurlPath",
  ];

  assert.equal(evaluateLocalRules(rules, { port: 8042 }).target, "WebPorts");
  assert.equal(evaluateLocalRules(rules, { dstPort: 443 }).target, "WebPorts");
  assert.equal(evaluateLocalRules(rules, { srcPort: 50005 }).target, "HighSrc");
  assert.equal(evaluateLocalRules(rules, { network: "UDP" }).target, "UdpGroup");
  assert.equal(
    evaluateLocalRules(rules, { process: "C:\\Users\\demo\\Chrome.exe" }).target,
    "Browser",
  );
  assert.equal(
    evaluateLocalRules(rules, { process: "c:/program files/app/worker.exe" }).target,
    "Worker",
  );
  assert.equal(
    evaluateLocalRules(rules, { process: "/usr/bin/curl" }).target,
    "CurlPath",
  );
  // Bare name must not match PROCESS-PATH
  assert.equal(evaluateLocalRules(rules, { process: "curl" }).matched, false);
});

test("evaluates composite AND / OR / NOT rules and avoids false positives with external rules", () => {
  const { evaluateLocalRules } = loadModule();
  const rules = [
    "AND,((DOMAIN-SUFFIX,openai.com),(DST-PORT,443),(NETWORK,tcp)),AI-TCP",
    "OR,((DOMAIN,alpha.test),(DOMAIN,beta.test)),OrGroup",
    "NOT,((IP-CIDR,192.168.0.0/16,no-resolve)),NotLan",
    "MATCH,Final",
  ];

  const andHit = evaluateLocalRules(rules, {
    host: "api.openai.com",
    dstPort: 443,
    network: "tcp",
  });
  assert.equal(andHit.line, 1);
  assert.equal(andHit.type, "AND");
  assert.equal(andHit.target, "AI-TCP");

  const orHit = evaluateLocalRules(rules, { host: "beta.test" });
  assert.equal(orHit.line, 2);
  assert.equal(orHit.target, "OrGroup");

  const notHit = evaluateLocalRules(rules, { ip: "1.1.1.1" });
  assert.equal(notHit.line, 3);
  assert.equal(notHit.target, "NotLan");
  assert.equal(notHit.noResolve, true);

  const notSkip = evaluateLocalRules(rules, { ip: "192.168.1.5" });
  assert.equal(notSkip.line, 4);
  assert.equal(notSkip.target, "Final");

  // External rules including NOT(GEOIP) must be recorded and never falsely match
  const externalRules = [
    "RULE-SET,ads,REJECT",
    "GEOSITE,cn,DIRECT",
    "GEOIP,CN,DIRECT,no-resolve",
    "IP-ASN,13335,CF",
    "NOT,((GEOIP,CN)),Proxy",
    "DOMAIN-SUFFIX,example.org,Example",
    "RULE-SET,after-match,ShouldNotBeListed",
  ];

  const extResult = evaluateLocalRules(externalRules, { host: "www.example.org" });
  assert.equal(extResult.matched, true);
  assert.equal(extResult.line, 6);
  assert.equal(extResult.target, "Example");
  assert.equal(extResult.skippedExternalRules.length, 5);
  assert.deepEqual(
    plain(extResult.skippedExternalRules.map((item) => item.line)),
    [1, 2, 3, 4, 5],
  );
  assert.ok(extResult.warning && extResult.warning.includes("5"));

  // Short-circuiting: OR(DOMAIN match, GEOIP) matches definitively; AND(DOMAIN mismatch, GEOIP) is definitively false
  const shortCircuitRules = [
    "OR,((DOMAIN,hit.test),(GEOIP,CN)),OrShortCircuit",
    "AND,((DOMAIN,nope.test),(GEOIP,CN)),AndShortCircuit",
    "MATCH,Fallback",
  ];
  const orScHit = evaluateLocalRules(shortCircuitRules, { host: "hit.test" });
  assert.equal(orScHit.line, 1);
  assert.equal(orScHit.target, "OrShortCircuit");
  assert.equal(orScHit.skippedExternalRules.length, 0);

  const andScMiss = evaluateLocalRules(shortCircuitRules, { host: "other.test" });
  assert.equal(andScMiss.line, 3);
  assert.equal(andScMiss.target, "Fallback");
  assert.deepEqual(
    plain(andScMiss.skippedExternalRules.map((item) => item.line)),
    [1],
  );
});

test("extractRulesFromYaml parses rules cleanly and handles invalid YAML input safely", () => {
  const { extractRulesFromYaml, evaluateLocalRules } = loadModule();
  const yaml = `
rules:
  - DOMAIN-SUFFIX,github.com,Proxy
  - MATCH,DIRECT
`;
  const rules = extractRulesFromYaml(yaml);
  assert.deepEqual(plain(rules), ["DOMAIN-SUFFIX,github.com,Proxy", "MATCH,DIRECT"]);
  assert.equal(evaluateLocalRules(rules, { host: "gist.github.com" }).target, "Proxy");
  assert.deepEqual(plain(extractRulesFromYaml("")), []);
  assert.deepEqual(plain(extractRulesFromYaml("mixed-port: 7890")), []);
});

test("unsupported rule types are reported as unknown instead of silently returning false", () => {
  const { evaluateLocalRules } = loadModule();
  const rules = [
    "SRC-IP-CIDR,192.168.1.0/24,LAN",
    "IN-TYPE,TUN,TunGroup",
    "PROCESS-NAME-WILDCARD,chrome*,Browser",
    "DOMAIN,hit.example.com,Target",
  ];
  const res = evaluateLocalRules(rules, { host: "hit.example.com" });
  assert.equal(res.matched, true);
  assert.equal(res.line, 4);
  assert.equal(res.target, "Target");
  assert.deepEqual(
    plain(res.skippedExternalRules.map((item) => item.type)),
    ["SRC-IP-CIDR", "IN-TYPE", "PROCESS-NAME-WILDCARD"],
  );
  assert.ok(res.warning && res.warning.includes("3"));
});
