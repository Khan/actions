#!/usr/bin/env node

/**
 * This script sets up a DNS firewall to block all outbound DNS traffic except
 * for the domains that are explicitly allowed. It uses Unbound to forward DNS
 * queries to the upstream DNS servers.
 *
 *
 * This script is largely based off of the one provided here:
 * https://www.kenmuse.com/blog/restricting-ip-access-on-github-hosted-runners/
 * But with additional tweaks to make it work on both Github Runners and our
 * self-hosted runners in Cloud Run.
 *
 * We want to make sure that this logic is able to run in both Github Runners
 * and our self-hosted runners in Cloud Run as we can sometimes switch between
 * the two.
 *
 * NOTE: This script needs to run as root in order to set up everything it needs.
 *
 * Usage:
 *   sudo node secure-network.js [options]
 *
 * Options:
 *   --conf-files=<paths>     Newline-, space-, or comma-separated paths to .conf allowlist
 *                            files to load. Blank/empty entries are silently ignored (useful
 *                            when callers construct the list with conditional expressions).
 *   --extra-domains=<list>   Space-separated list of additional domains to allow.
 *
 * Environment (set by main.js from the action inputs):
 *   CONF_FILES, EXTRA_DOMAINS  As above.
 *   FALLBACK_DNS               Space-separated resolver IPs that Unbound uses
 *                              beside the system upstream. Empty means the
 *                              default (Cloudflare); "none" turns it off.
 *
 * github.conf (bundled alongside this script) is always loaded automatically.
 */

/* eslint-disable no-console */
const {execFile, execSync} = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

// Max parallel dig lookups. Enough to hide per-query latency; low enough
// not to flood the upstream resolver.
const DNS_CONCURRENCY = 16;

// Cloudflare DNS IPs used both as the default unbound forward fallbacks (see
// the `fallback-dns` input) and for DoH blocking.
const CLOUDFLARE_DNS_IPS = ["1.1.1.1", "1.0.0.1"];

// Final DNS check: look up each domain at most this many times in total
// (so 2 retries). Before retry N, wait VERIFY_RETRY_DELAY_MS * N (2 s, then
// 4 s).
const VERIFY_ATTEMPTS = 3;
const VERIFY_RETRY_DELAY_MS = 2000;

// Longest time (seconds) Unbound keeps a negative answer (NXDOMAIN/NODATA).
// Without this, `cache-min-ttl` holds a negative answer for an hour, so a
// retry reads the cached NXDOMAIN instead of asking the upstream again.
// Keep it shorter than VERIFY_RETRY_DELAY_MS so every retry asks the upstream.
const UNBOUND_MAX_NEGATIVE_TTL_S = 1;

const UNBOUND_CONF_PATH = "/etc/unbound/unbound.conf";

// Files made immutable once the lockdown is in place.
const LOCKED_FILES = [
    UNBOUND_CONF_PATH,
    "/etc/unbound/allowlist.conf",
    "/etc/resolv.conf",
];

// DoH provider IPs to block via iptables.
const DOH_PROVIDER_IPV4 = {
    Cloudflare: [...CLOUDFLARE_DNS_IPS, "104.16.248.249", "104.16.249.249"],
    Google: ["8.8.8.8", "8.8.4.4"],
    Quad9: ["9.9.9.9"],
    OpenDNS: ["208.67.222.222", "208.67.220.220"],
};
const DOH_PROVIDER_IPV6 = {
    Cloudflare: ["2606:4700:4700::1111", "2606:4700:4700::1001"],
    Google: ["2001:4860:4860::8888", "2001:4860:4860::8844"],
    Quad9: ["2620:fe::fe"],
    OpenDNS: ["2620:119:35::35", "2620:119:53::53"],
};

// ---------------------------------------------------------------------------
// Unit-tested helpers (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Parse process.argv-style arguments into conf file paths and positional domains.
 * @param {string[]} argv
 * @returns {{confFiles: string[], domains: string[]}}
 */
function parseArgs(argv) {
    const confFiles = [];
    const domains = [];

    for (const arg of argv) {
        const match = arg.match(/^--([^=]+)=([\s\S]*)$/);
        if (match) {
            const [, key, value] = match;
            if (key === "conf-files") {
                // Split by comma, newline, or whitespace; filter empty strings
                // (handles blank lines from GH Actions conditional expressions
                // resolving to '').
                confFiles.push(
                    ...value
                        .split(/[\s,]+/)
                        .map((s) => s.trim())
                        .filter(Boolean),
                );
            } else if (key === "extra-domains") {
                // Space-separated list of additional domains to allow.
                domains.push(
                    ...value
                        .split(/\s+/)
                        .map((s) => s.trim())
                        .filter(Boolean),
                );
            } else {
                throw new Error(`Unknown flag: --${key}`);
            }
        } else {
            domains.push(arg);
        }
    }

    return {confFiles, domains};
}

/**
 * Returns true if the domain is syntactically valid (optionally wildcard-prefixed).
 * @param {string} domain
 * @returns {boolean}
 */
function validateDomain(domain) {
    return /^(\*\.)?[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(domain);
}

/**
 * Extract non-loopback nameserver IPs from resolv.conf content.
 * @param {string} content
 * @returns {string[]}
 */
function parseNameservers(content) {
    return content
        .split("\n")
        .filter((line) => /^nameserver\s/.test(line))
        .map((line) => line.trim().split(/\s+/)[1])
        .filter((ip) => !/^127\./.test(ip));
}

/**
 * Extract search domain list from resolv.conf content.
 * @param {string} content
 * @returns {string[]}
 */
function parseSearchDomains(content) {
    const searchLine = content
        .split("\n")
        .find((line) => /^search\s/.test(line));
    if (!searchLine) {
        return [];
    }
    return searchLine.trim().split(/\s+/).slice(1).filter(Boolean);
}

/**
 * Build Unbound local-zone lines from the GitHub meta API JSON response.
 * @param {object} metaJson
 * @returns {string[]}
 */
function parseGithubActionsDomains(metaJson) {
    const inbound = metaJson?.domains?.actions_inbound;
    if (!inbound) {
        return [];
    }
    const lines = [];
    for (const d of inbound.full_domains ?? []) {
        lines.push(`local-zone: "${d}" transparent`);
    }
    for (const d of inbound.wildcard_domains ?? []) {
        lines.push(`local-zone: "${stripWildcard(d)}" transparent`);
    }
    return lines;
}

/**
 * Assemble and deduplicate all allowlist entries into a single config string.
 * @param {string[]} searchDomains
 * @param {string[]} extraDomains  Already-stripped or raw domain strings
 * @param {string[]} githubDomainLines  Pre-formatted local-zone lines
 * @returns {string}
 */
function buildAllowlistLines(searchDomains, extraDomains, githubDomainLines) {
    const lines = [];
    lines.push("# Deny all domains by default");
    lines.push('local-zone: "." refuse');

    if (searchDomains.length > 0) {
        lines.push("# Allow internal search domains");
        for (const d of searchDomains) {
            lines.push(`local-zone: "${d}" transparent`);
        }
    }

    if (extraDomains.length > 0) {
        lines.push("# Caller-supplied allowed domains");
        for (const d of extraDomains) {
            // Strip leading '*.' — Unbound local-zones are inherently
            // wildcard-inclusive, so '*.foo.com' must be written as 'foo.com'.
            lines.push(`local-zone: "${stripWildcard(d)}" transparent`);
        }
    }

    if (githubDomainLines.length > 0) {
        lines.push("# GitHub Actions domains");
        lines.push(...githubDomainLines);
    }

    // Deduplicate while preserving order (mirrors awk '!seen[$0]++').
    const seen = new Set();
    return (
        lines
            .filter((line) => {
                if (seen.has(line)) {
                    return false;
                }
                seen.add(line);
                return true;
            })
            .join("\n") + "\n"
    );
}

/**
 * Parse the FALLBACK_DNS value (the `fallback-dns` input).
 * Empty means the default (Cloudflare). "none" means no fallback.
 * Throws on a value that is not an IP address.
 * @param {string | undefined} value
 * @returns {string[]}
 */
function parseFallbackDns(value) {
    const trimmed = (value ?? "").trim();
    if (trimmed === "") {
        return [...CLOUDFLARE_DNS_IPS];
    }
    if (trimmed.toLowerCase() === "none") {
        return [];
    }
    const ips = trimmed.split(/[\s,]+/).filter(Boolean);
    for (const ip of ips) {
        if (!net.isIP(ip)) {
            throw new Error(`Invalid fallback-dns IP address: ${ip}`);
        }
    }
    return ips;
}

/**
 * Return a complete unbound.conf string for the given upstream IPs.
 * The fallback IPs (default: Cloudflare) come after the upstream IPs.
 * @param {string[]} upstreamIps
 * @param {string[]} [fallbackIps]
 * @returns {string}
 */
function buildUnboundConf(upstreamIps, fallbackIps = CLOUDFLARE_DNS_IPS) {
    const forwardAddrs = [...new Set([...upstreamIps, ...fallbackIps])]
        .map((ip) => `    forward-addr: ${ip}`)
        .join("\n");

    return `server:
    interface: 127.0.0.1
    access-control: 127.0.0.0/8 allow
    hide-identity: yes
    hide-version: yes
    num-threads: 2
    outgoing-range: 512
    msg-cache-size: 4m
    rrset-cache-size: 8m
    prefetch: yes
    cache-min-ttl: 3600
    cache-max-negative-ttl: ${UNBOUND_MAX_NEGATIVE_TTL_S}
    logfile: "/tmp/unbound.log"
    verbosity: 3
    log-queries: yes
    include: "/etc/unbound/allowlist.conf"

forward-zone:
    name: "."
${forwardAddrs}
`;
}

/**
 * Read a .conf allowlist file, strip comment lines and blank lines, and
 * return the remaining entries as an array.
 * @param {string} filePath
 * @returns {string[]}
 */
function loadAllowlistFile(filePath) {
    const content = fs.readFileSync(filePath, "utf8");
    return content
        .split("\n")
        .map((line) => line.replace(/#.*$/, "").trim())
        .filter(Boolean);
}

/**
 * Remove a leading '*.' wildcard prefix from a domain, if present.
 * @param {string} domain
 * @returns {string}
 */
function stripWildcard(domain) {
    return domain.startsWith("*.") ? domain.slice(2) : domain;
}

/**
 * Map over items with at most `limit` calls of `fn` in flight.
 * Results keep the input order.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i]);
        }
    };
    await Promise.all(
        Array.from({length: Math.min(limit, items.length)}, worker),
    );
    return results;
}

/**
 * Look up each domain. Retry the ones that fail, up to `attempts` lookups in
 * all. Before retry N, wait `delayMs * N`, then call `beforeRetry` with the
 * failed domains (for logging).
 * @param {string[]} domains
 * @param {object} opts
 * @param {(domain: string) => Promise<boolean>} opts.lookup
 * @param {(domains: string[]) => void | Promise<void>} [opts.beforeRetry]
 * @param {number} [opts.attempts]
 * @param {number} [opts.delayMs]
 * @param {number} [opts.concurrency]
 * @param {(ms: number) => Promise<void>} [opts.sleep]
 * @returns {Promise<{failed: string[], recovered: string[]}>}
 */
async function verifyDomains(
    domains,
    {
        lookup,
        beforeRetry = () => {},
        attempts = VERIFY_ATTEMPTS,
        delayMs = VERIFY_RETRY_DELAY_MS,
        concurrency = DNS_CONCURRENCY,
        sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    },
) {
    let pending = [...new Set(domains)];
    const firstFailures = new Set();
    for (
        let attempt = 1;
        attempt <= attempts && pending.length > 0;
        attempt++
    ) {
        if (attempt > 1) {
            await sleep(delayMs * (attempt - 1));
            await beforeRetry(pending);
        }
        const ok = await mapWithConcurrency(pending, concurrency, lookup);
        pending = pending.filter((_, i) => !ok[i]);
        if (attempt === 1) {
            pending.forEach((d) => firstFailures.add(d));
        }
    }
    const failed = new Set(pending);
    return {
        failed: pending,
        recovered: [...firstFailures].filter((d) => !failed.has(d)),
    };
}

/**
 * Decide what the exit handler does about the DNS lockdown. It fails closed:
 * it never removes a firewall rule, and once the lockdown has started it
 * never points /etc/resolv.conf back at the upstream.
 *
 * - "none": the run succeeded, or failed before /etc/resolv.conf was backed
 *   up (nothing to undo).
 * - "restore": the run failed before the first firewall rule was added.
 *   Nothing is locked down yet, so restoring the original /etc/resolv.conf
 *   opens nothing.
 * - "keep-lockdown": the run failed after the lockdown started. Keep the
 *   firewall rules and keep /etc/resolv.conf pointed at Unbound (127.0.0.1).
 *   If Unbound is answering, allowlisted hosts (GitHub included) still
 *   resolve, so later steps can finish and the job ends promptly.
 *
 * @param {number} code  Process exit code.
 * @param {{resolvConfBackedUp: boolean, lockdownStarted: boolean}} state
 * @returns {"none" | "restore" | "keep-lockdown"}
 */
function planExitCleanup(code, {resolvConfBackedUp, lockdownStarted}) {
    if (code === 0) {
        return "none";
    }
    if (lockdownStarted) {
        return "keep-lockdown";
    }
    return resolvConfBackedUp ? "restore" : "none";
}

// ---------------------------------------------------------------------------
// I/O helpers (not unit-tested)
// ---------------------------------------------------------------------------

function run(cmd) {
    execSync(cmd, {stdio: "inherit"});
}

function runQuiet(cmd) {
    return execSync(cmd, {stdio: "pipe", encoding: "utf8"}).trim();
}

/**
 * Run dig and return its trimmed stdout ("" on failure).
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function digAsync(args) {
    return new Promise((resolve) => {
        execFile("dig", args, {encoding: "utf8"}, (err, stdout) => {
            resolve(err ? "" : stdout.trim());
        });
    });
}

function blockDoH(table, action, ips) {
    for (const ip of ips) {
        run(`${table} -A OUTPUT -d ${ip} -p tcp --dport 443 -j ${action}`);
    }
}

/**
 * Returns true if Unbound on 127.0.0.1 answers a lookup for github.com.
 * @returns {boolean}
 */
function unboundAnswers() {
    try {
        return !!runQuiet(
            "dig @127.0.0.1 github.com A +short +timeout=2 +retry=0",
        );
    } catch (_) {
        return false;
    }
}

// ---------------------------------------------------------------------------
// Main orchestration
// ---------------------------------------------------------------------------

let resolvConfBakExists = false;
// Set just before the first firewall rule is appended (Step 7). From then on
// a failed run keeps the lockdown; see planExitCleanup.
let lockdownStarted = false;

process.on("exit", (code) => {
    const plan = planExitCleanup(code, {
        resolvConfBackedUp: resolvConfBakExists,
        lockdownStarted,
    });
    if (plan === "keep-lockdown") {
        // Fail closed. Restoring the upstream resolv.conf here used to hang
        // the job: the REJECT rules stayed, so no name resolved at all.
        // Removing the rules instead would lift the lockdown for the rest of
        // the job. Keep both, and let Unbound keep serving the allowlist.
        console.error(
            `ERROR: Script failed (exit ${code}). The DNS lockdown stays in place: the firewall rules are kept and /etc/resolv.conf still points at Unbound (127.0.0.1).`,
        );
        // Same immutable flags as a successful run (Step 11).
        for (const f of LOCKED_FILES) {
            try {
                execSync(`chattr +i ${f}`, {stdio: "pipe"});
            } catch (_) {
                /* best-effort, as in Step 11 */
            }
        }
        if (unboundAnswers()) {
            console.error(
                "Unbound is answering, so allowlisted hosts (GitHub included) still resolve and later steps can finish.",
            );
        } else {
            console.error(
                "WARNING: Unbound is not answering. No name resolves for the rest of this job, so later steps (artifact upload, runner status reports) may stall until the job times out.",
            );
        }
    } else if (plan === "restore") {
        console.error(
            `ERROR: Script failed (exit ${code}) before the DNS lockdown started, restoring original /etc/resolv.conf...`,
        );
        try {
            execSync("chattr -i /etc/resolv.conf", {stdio: "pipe"});
        } catch (_) {
            /* ignore */
        }
        try {
            fs.copyFileSync("/etc/resolv.conf.bak", "/etc/resolv.conf");
            console.error("Restored /etc/resolv.conf from backup.");
        } catch (_) {
            /* ignore */
        }
    }
    try {
        fs.unlinkSync("/etc/resolv.conf.bak");
    } catch (_) {
        /* ignore */
    }
});

async function main() {
    console.log("Starting Unbound DNS firewall setup...");

    // --- Read inputs from env vars ---
    // action.yml sets CONF_FILES and EXTRA_DOMAINS in the step env: block and
    // passes them explicitly through sudo env. Reading from the environment
    // avoids shell quoting/newline issues that arise when multiline block-scalar
    // inputs are forwarded via CLI args.
    const confFiles = (process.env.CONF_FILES || "")
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    const extraDomains = (process.env.EXTRA_DOMAINS || "")
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
    let fallbackDns;
    try {
        fallbackDns = parseFallbackDns(process.env.FALLBACK_DNS);
    } catch (err) {
        console.error(`ERROR: ${err.message}`);
        process.exit(1);
    }

    // --- Step 0: Install dependencies ---
    console.log(
        "Installing required packages (skipping already-installed ones)...",
    );
    const pkgsNeeded = ["unbound", "dnsutils"].filter((pkg) => {
        try {
            runQuiet(`dpkg -s ${pkg}`);
            return false;
        } catch (_) {
            return true;
        }
    });
    if (pkgsNeeded.length > 0) {
        console.log(`Installing: ${pkgsNeeded.join(" ")}`);
        process.env.DEBIAN_FRONTEND = "noninteractive";
        run("apt-get -y update");
        run(
            `apt-get install -y --no-install-recommends ${pkgsNeeded.join(
                " ",
            )}`,
        );
    } else {
        console.log("All required packages already installed.");
    }

    // --- Step 1: Validate caller-supplied domains ---
    for (const domain of extraDomains) {
        if (!validateDomain(domain)) {
            console.error(`ERROR: Invalid domain: ${domain}`);
            process.exit(1);
        }
    }

    // --- Load allowlist domains ---
    // Always load the bundled github.conf, then any caller-supplied conf files.
    const allDomains = [
        ...loadAllowlistFile(path.join(__dirname, "github.conf")),
        ...confFiles.flatMap((p) => loadAllowlistFile(path.resolve(p))),
        ...extraDomains,
    ];

    // --- Step 2: Discover upstream DNS ---
    console.log("Detecting upstream DNS servers from /etc/resolv.conf...");
    const resolvContent = fs.readFileSync("/etc/resolv.conf", "utf8");
    let upstreamDns = parseNameservers(resolvContent);
    const searchDomains = parseSearchDomains(resolvContent);

    // If resolv.conf only lists loopback stubs (common on Ubuntu with
    // systemd-resolved), read the real upstream from systemd-resolved's config.
    if (upstreamDns.length === 0) {
        const fallbackPath = "/run/systemd/resolve/resolv.conf";
        if (fs.existsSync(fallbackPath)) {
            const fallbackContent = fs.readFileSync(fallbackPath, "utf8");
            upstreamDns = parseNameservers(fallbackContent);
            if (upstreamDns.length > 0) {
                console.log(
                    `Detected loopback stub resolver; using real upstream: ${upstreamDns.join(
                        " ",
                    )}`,
                );
            }
        }
    }

    if (upstreamDns.length === 0) {
        console.error(
            "ERROR: Could not determine upstream DNS servers. Exiting.",
        );
        process.exit(1);
    }
    console.log(`Found upstream DNS servers: ${upstreamDns.join(" ")}`);
    console.log(
        fallbackDns.length > 0
            ? `Fallback DNS servers: ${fallbackDns.join(" ")}`
            : "Fallback DNS servers: none",
    );
    if (searchDomains.length > 0) {
        console.log(`Found search domain: ${searchDomains.join(" ")}`);
    }

    // --- Step 3: Load GitHub Actions domains ---
    // Bundled, not fetched: unauthenticated meta API calls from shared
    // egress IPs get rate limited. gen-github-meta.sh refreshes the file.
    console.log("Loading GitHub Actions domains...");
    const githubMeta = JSON.parse(
        fs.readFileSync(path.join(__dirname, "github-meta.json"), "utf8"),
    );
    const githubActionsDomainLines = parseGithubActionsDomains(githubMeta);
    if (githubActionsDomainLines.length === 0) {
        console.error("ERROR: Failed to parse github-meta.json.");
        process.exit(1);
    }

    // --- Step 4: Configure Unbound ---
    console.log("Configuring Unbound to forward allowed traffic...");
    fs.writeFileSync(
        UNBOUND_CONF_PATH,
        buildUnboundConf(upstreamDns, fallbackDns),
    );

    // --- Step 5: Create the allowlist ---
    console.log("Building domain allowlist...");
    fs.writeFileSync(
        "/etc/unbound/allowlist.conf",
        buildAllowlistLines(
            searchDomains,
            allDomains,
            githubActionsDomainLines,
        ),
    );

    // --- Step 6: Validate config, redirect DNS, start Unbound ---
    console.log("Validating Unbound config syntax...");
    run(`unbound-checkconf ${UNBOUND_CONF_PATH}`);

    console.log("Saving original DNS configuration...");
    fs.copyFileSync("/etc/resolv.conf", "/etc/resolv.conf.bak");
    resolvConfBakExists = true;

    console.log("Starting Unbound...");
    // Stop any existing instance so it doesn't hold port 53 with the default
    // (allow-all) config. No-op on runners without systemd (e.g. Cloud Run).
    try {
        run("systemctl stop unbound");
    } catch (_) {
        /* no systemd in some envs */
    }
    run(`unbound -c ${UNBOUND_CONF_PATH}`);

    console.log("Verifying Unbound is responding to queries...");
    let unboundReady = false;
    for (let i = 0; i < 5; i++) {
        try {
            const result = runQuiet(
                "dig @127.0.0.1 github.com A +short +timeout=2 +retry=0",
            );
            if (result) {
                unboundReady = true;
                break;
            }
        } catch (_) {
            /* not ready yet */
        }
        await new Promise((r) => setTimeout(r, 1000));
    }
    if (!unboundReady) {
        console.error(
            "ERROR: Unbound is not responding to DNS queries. Aborting.",
        );
        process.exit(1);
    }
    console.log("Unbound is running and responding to queries.");
    try {
        console.log(`Unbound PID: ${runQuiet("pgrep -n unbound")}`);
    } catch (_) {
        /* pgrep not available — non-fatal */
    }

    console.log("Redirecting DNS to local Unbound resolver...");
    // On Ubuntu with systemd-resolved, /etc/resolv.conf is a symlink to
    // /run/systemd/resolve/stub-resolv.conf on tmpfs. Writing through the symlink
    // lets systemd-resolved silently overwrite our change, and chattr +i is a
    // no-op on tmpfs (unsupported filesystem). Remove any existing symlink
    // first so we create a real file on /etc (ext4), where chattr can lock it.
    if (
        fs.existsSync("/etc/resolv.conf") &&
        fs.lstatSync("/etc/resolv.conf").isSymbolicLink()
    ) {
        fs.unlinkSync("/etc/resolv.conf");
        console.log(
            "  Removed /etc/resolv.conf symlink (was managed by systemd-resolved).",
        );
    }
    fs.writeFileSync("/etc/resolv.conf", "nameserver 127.0.0.1\n");
    // resolv.conf.bak is kept until process exit. The exit handler restores
    // it only if setup fails before the lockdown below starts.

    // --- Step 7: Configure iptables for IPv4 DNS ---
    console.log("Configuring iptables rules...");
    lockdownStarted = true;
    // Allow the 'unbound' user to make outbound DNS queries
    run(
        "iptables -A OUTPUT -p udp -m owner --uid-owner unbound -d 0/0 --dport 53 -j ACCEPT",
    );
    run(
        "iptables -A OUTPUT -p tcp -m owner --uid-owner unbound -d 0/0 --dport 53 -j ACCEPT",
    );
    // Allow DNS queries on the loopback interface (system -> unbound)
    run("iptables -A OUTPUT -p udp -d 127.0.0.1 --dport 53 -j ACCEPT");
    run("iptables -A OUTPUT -p tcp -d 127.0.0.1 --dport 53 -j ACCEPT");
    // Block all other outbound DNS traffic
    run("iptables -A OUTPUT -p udp --dport 53 -j REJECT");
    run("iptables -A OUTPUT -p tcp --dport 53 -j REJECT");
    console.log("iptables configuration complete.");
    try {
        console.log("iptables OUTPUT chain:");
        console.log(runQuiet("iptables -L OUTPUT -n --line-numbers"));
    } catch (_) {
        /* best-effort */
    }

    // --- Step 8: Configure ip6tables for IPv6 DNS (best-effort) ---
    let hasIpv6 = false;
    try {
        runQuiet("ip6tables -L -n");
        hasIpv6 = true;
    } catch (_) {
        /* not available */
    }

    if (hasIpv6) {
        console.log("Configuring ip6tables rules...");
        // Allow the 'unbound' user to make outbound DNS queries over IPv6
        run(
            "ip6tables -A OUTPUT -p udp -m owner --uid-owner unbound -d ::/0 --dport 53 -j ACCEPT",
        );
        run(
            "ip6tables -A OUTPUT -p tcp -m owner --uid-owner unbound -d ::/0 --dport 53 -j ACCEPT",
        );
        // Allow DNS queries to localhost over IPv6
        run("ip6tables -A OUTPUT -p udp -d ::1 --dport 53 -j ACCEPT");
        run("ip6tables -A OUTPUT -p tcp -d ::1 --dport 53 -j ACCEPT");
        // Block all other outbound IPv6 DNS traffic.
        // Use DROP instead of REJECT: the ip6t_REJECT kernel module is not
        // available in all environments (e.g. some Cloud Run containers).
        run("ip6tables -A OUTPUT -p udp --dport 53 -j DROP");
        run("ip6tables -A OUTPUT -p tcp --dport 53 -j DROP");
        console.log("ip6tables configuration complete.");
    } else {
        console.log("WARN: IPv6 not available, skipping ip6tables rules.");
    }

    // --- Step 9: Block DNS-over-TLS (port 853) ---
    console.log("Blocking DNS-over-TLS...");
    run("iptables -A OUTPUT -p tcp --dport 853 -j REJECT");
    if (hasIpv6) {
        run("ip6tables -A OUTPUT -p tcp --dport 853 -j DROP");
    }

    // --- Step 10: Block DNS-over-HTTPS providers ---
    console.log("Blocking known DNS-over-HTTPS providers...");
    for (const [provider, ips] of Object.entries(DOH_PROVIDER_IPV4)) {
        console.log(`  Blocking ${provider} DoH (IPv4)...`);
        blockDoH("iptables", "REJECT", ips);
    }
    if (hasIpv6) {
        for (const [provider, ips] of Object.entries(DOH_PROVIDER_IPV6)) {
            console.log(`  Blocking ${provider} DoH (IPv6)...`);
            blockDoH("ip6tables", "DROP", ips);
        }
    }
    console.log("DNS-over-HTTPS/TLS blocking complete.");

    // --- Step 10b: Verify Unbound is still alive after iptables lockdown ---
    // If Unbound died during lockdown, DNS is now completely broken (resolv.conf
    // points to 127.0.0.1 but nothing is listening there, and iptables blocks
    // all external DNS). Fail the step here so the cause is clear. The exit
    // handler keeps the lockdown, so later steps may stall (see
    // planExitCleanup).
    console.log("Verifying Unbound is still alive after iptables lockdown...");
    try {
        const pid = runQuiet("pgrep -n unbound");
        console.log(`  Unbound still running (PID ${pid}). OK.`);
    } catch (_) {
        console.error(
            "ERROR: Unbound process has died after iptables lockdown — DNS is now broken.",
        );
        process.exit(1);
    }

    // --- Step 11: Lock down configuration files (best-effort) ---
    console.log("Locking down configuration files...");
    for (const f of LOCKED_FILES) {
        try {
            run(`chattr +i ${f}`);
        } catch (_) {
            console.log(
                `WARN: chattr not available, skipping immutable flag on ${f}`,
            );
        }
    }

    // --- Step 12: Final end-to-end DNS verification through system resolver ---
    console.log(
        "Final DNS verification (system resolver → Unbound → upstream)...",
    );
    const verifyNames = allDomains.map(stripWildcard);
    const {failed, recovered} = await verifyDomains(verifyNames, {
        lookup: async (name) =>
            !!(await digAsync([name, "A", "+short", "+timeout=5", "+retry=1"])),
        beforeRetry: (names) => console.log(`  Retrying: ${names.join(" ")}`),
    });
    const failedSet = new Set(failed);
    const recoveredSet = new Set(recovered);
    for (const name of new Set(verifyNames)) {
        if (failedSet.has(name)) {
            console.log(
                `  ✗ ${name} (FAILED after ${VERIFY_ATTEMPTS} attempts — DNS broken for this domain after lockdown)`,
            );
        } else if (recoveredSet.has(name)) {
            console.log(`  ✓ ${name} (after retry)`);
        } else {
            console.log(`  ✓ ${name}`);
        }
    }
    if (failed.length > 0) {
        console.error(
            "ERROR: Post-lockdown DNS verification failed. Unbound log:",
        );
        try {
            console.error(fs.readFileSync("/tmp/unbound.log", "utf8"));
        } catch (_) {
            console.error("(log not available)");
        }
        process.exit(1);
    }

    console.log("Unbound DNS firewall setup complete.");
}

// ---------------------------------------------------------------------------
// Exports (for unit testing) and entry point
// ---------------------------------------------------------------------------

module.exports = {
    parseArgs,
    validateDomain,
    parseNameservers,
    parseSearchDomains,
    parseGithubActionsDomains,
    buildAllowlistLines,
    buildUnboundConf,
    parseFallbackDns,
    loadAllowlistFile,
    stripWildcard,
    mapWithConcurrency,
    verifyDomains,
    planExitCleanup,
    UNBOUND_MAX_NEGATIVE_TTL_S,
    VERIFY_RETRY_DELAY_MS,
};

// Only run main when executed directly (not when require()'d by tests).
if (require.main === module) {
    main().catch((err) => {
        console.error(err.stack ?? err.message);
        process.exit(1);
    });
}
