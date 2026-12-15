const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");

function findBash() {
  if (process.platform !== "win32") {
    const probe = cp.spawnSync("bash", ["--version"], { encoding: "utf8" });
    return probe.status === 0 ? "bash" : null;
  }
  for (const candidate of [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function toPosixPath(p) {
  return p.replace(/\\/g, "/").replace(/^([A-Za-z]):\//, (_, drive) => `/${drive.toLowerCase()}/`);
}

test("set_dns.sh and unset_dns.sh use LF endings, preserve original DNS across repeats, and restore across NIC switches", (t) => {
  const repoRoot = path.resolve(__dirname, "..");
  const setDnsPath = path.join(repoRoot, "scripts", "set_dns.sh");
  const unsetDnsPath = path.join(repoRoot, "scripts", "unset_dns.sh");

  assert.equal(
    fs.readFileSync(setDnsPath).includes(0x0d),
    false,
    "scripts/set_dns.sh must use LF line endings (no CR bytes)",
  );
  assert.equal(
    fs.readFileSync(unsetDnsPath).includes(0x0d),
    false,
    "scripts/unset_dns.sh must use LF line endings (no CR bytes)",
  );

  const bashBin = findBash();
  if (!bashBin) {
    t.skip("bash not available on this host");
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "verge-dns-test-"));
  try {
    const binDir = path.join(tmpRoot, "bin");
    const stateDir = path.join(tmpRoot, "state");
    const dnsDir = path.join(tmpRoot, "dns");
    const nicFile = path.join(tmpRoot, "nic");
    const logFile = path.join(tmpRoot, "calls.log");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(dnsDir, { recursive: true });

    fs.writeFileSync(
      path.join(binDir, "route"),
      '#!/bin/bash\necho "   interface: $(cat "$MOCK_NIC_FILE")"\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(binDir, "ifconfig"),
      '#!/bin/bash\necho "status: active"\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(binDir, "networksetup"),
      [
        "#!/bin/bash",
        'echo "$*" >> "$MOCK_LOG_FILE"',
        'if [ "$1" = "-listnetworkserviceorder" ]; then',
        '  printf "(1) Wi-Fi\\n(Hardware Port: Wi-Fi, Device: en0)\\n\\n(2) USB LAN\\n(Hardware Port: USB LAN, Device: en5)\\n"',
        'elif [ "$1" = "-getdnsservers" ]; then',
        '  port="$2"',
        '  if [ -f "$MOCK_STATE_DIR/$port" ]; then',
        '    cat "$MOCK_STATE_DIR/$port"',
        "  else",
        '    printf "There aren\'t any DNS Servers set on %s.\\n" "$port"',
        "  fi",
        'elif [ "$1" = "-setdnsservers" ]; then',
        '  port="$2"',
        "  shift 2",
        '  if [ "$1" = "empty" ]; then',
        '    printf "There aren\'t any DNS Servers set on %s.\\n" "$port" > "$MOCK_STATE_DIR/$port"',
        "  else",
        '    printf "%s\\n" "$@" > "$MOCK_STATE_DIR/$port"',
        "  fi",
        "fi",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    fs.writeFileSync(path.join(dnsDir, "USB LAN"), "1.1.1.1\n8.8.8.8\n");

    const runBash = (cmd) => {
      const posixBin = toPosixPath(binDir);
      const res = cp.spawnSync(
        bashBin,
        ["-c", `export PATH="${posixBin}:$PATH"; set -euo pipefail; ${cmd}`],
        {
          cwd: stateDir,
          encoding: "utf8",
          env: {
            ...process.env,
            MOCK_NIC_FILE: toPosixPath(nicFile),
            MOCK_LOG_FILE: toPosixPath(logFile),
            MOCK_STATE_DIR: toPosixPath(dnsDir),
          },
        },
      );
      assert.equal(
        res.status,
        0,
        `bash command failed (${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
      );
    };

    const posixSetDns = toPosixPath(setDnsPath);
    const posixUnsetDns = toPosixPath(unsetDnsPath);

    // 1. Enable on Wi-Fi (initially DHCP empty)
    fs.writeFileSync(nicFile, "en0\n");
    runBash(`bash "${posixSetDns}" 223.6.6.6`);
    assert.equal(fs.readFileSync(path.join(dnsDir, "Wi-Fi"), "utf8").trim(), "223.6.6.6");
    assert.equal(
      fs.readFileSync(path.join(stateDir, ".original_dns.txt"), "utf8"),
      "# hardware_port=Wi-Fi\nempty\n",
    );

    // 2. Idempotent repeat must NOT overwrite original `empty` backup with `223.6.6.6` or re-run -setdnsservers
    fs.writeFileSync(logFile, "");
    runBash(`bash "${posixSetDns}" 223.6.6.6`);
    assert.equal(
      fs.readFileSync(logFile, "utf8").includes("-setdnsservers"),
      false,
      "idempotent set_dns.sh should skip redundant -setdnsservers writes",
    );
    assert.equal(
      fs.readFileSync(path.join(stateDir, ".original_dns.txt"), "utf8"),
      "# hardware_port=Wi-Fi\nempty\n",
    );

    // 3. Switch physical interface to USB LAN while TUN stays on -> Wi-Fi restored to DHCP, USB LAN backed up & overridden
    fs.writeFileSync(nicFile, "en5\n");
    runBash(`bash "${posixSetDns}" 223.6.6.6`);
    assert.match(fs.readFileSync(path.join(dnsDir, "Wi-Fi"), "utf8"), /There aren't any DNS Servers/);
    assert.equal(fs.readFileSync(path.join(dnsDir, "USB LAN"), "utf8").trim(), "223.6.6.6");
    assert.equal(
      fs.readFileSync(path.join(stateDir, ".original_dns.txt"), "utf8"),
      "# hardware_port=USB LAN\n1.1.1.1\n8.8.8.8\n",
    );

    // 4. Unplug USB LAN (active NIC is en0 again), then disable TUN -> unset_dns.sh restores USB LAN (not Wi-Fi!)
    fs.writeFileSync(nicFile, "en0\n");
    runBash(`bash "${posixUnsetDns}"`);
    assert.equal(fs.existsSync(path.join(stateDir, ".original_dns.txt")), false);
    assert.equal(fs.readFileSync(path.join(dnsDir, "USB LAN"), "utf8").trim(), "1.1.1.1\n8.8.8.8");

    // 5. Fast-exit unset_dns.sh when .original_dns.txt does not exist -> zero networksetup invocations
    fs.writeFileSync(logFile, "");
    runBash(`bash "${posixUnsetDns}"`);
    assert.equal(fs.readFileSync(logFile, "utf8"), "");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
