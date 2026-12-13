import {describe, it, expect, vi} from "vitest";
import {createRequire} from "module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {fileURLToPath} from "node:url";

const require = createRequire(import.meta.url);

const {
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
} = require("./secure-network.js");

// ---------------------------------------------------------------------------
// parseArgs
// ---------------------------------------------------------------------------

describe("parseArgs", () => {
    it("should return empty conf files and domains for empty input", () => {
        // Arrange
        const argv: string[] = [];

        // Act
        const result = parseArgs(argv);

        // Assert
        expect(result).toEqual({confFiles: [], domains: []});
    });

    it("should parse --conf-files with a single path", () => {
        // Arrange
        const argv = ["--conf-files=path/to/foo.conf"];

        // Act
        const result = parseArgs(argv);

        // Assert
        expect(result.confFiles).toEqual(["path/to/foo.conf"]);
    });

    it("should parse --conf-files with multiple comma-separated paths", () => {
        // Arrange
        const argv = [
            "--conf-files=path/to/foo.conf,path/to/bar.conf,path/to/baz.conf",
        ];

        // Act
        const result = parseArgs(argv);

        // Assert
        expect(result.confFiles).toEqual([
            "path/to/foo.conf",
            "path/to/bar.conf",
            "path/to/baz.conf",
        ]);
    });

    it("should filter empty entries from --conf-files (blank lines from conditional expressions)", () => {
        // Arrange
        const argv = ["--conf-files=,foo.conf,,bar.conf,"];

        // Act
        const result = parseArgs(argv);

        // Assert
        expect(result.confFiles).toEqual(["foo.conf", "bar.conf"]);
    });

    it("should collect positional args as domains", () => {
        // Arrange
        const argv = ["github.com", "example.com"];

        // Act
        const result = parseArgs(argv);

        // Assert
        expect(result.domains).toEqual(["github.com", "example.com"]);
    });

    it("should separate --conf-files flag and positional args", () => {
        // Arrange
        const argv = [
            "--conf-files=foo.conf",
            "my-domain.com",
            "other-domain.com",
        ];

        // Act
        const result = parseArgs(argv);

        // Assert
        expect(result.confFiles).toEqual(["foo.conf"]);
        expect(result.domains).toEqual(["my-domain.com", "other-domain.com"]);
    });

    it("should throw on an unknown flag", () => {
        // Arrange
        const argv = ["--unknown-flag=true"];

        // Act
        const underTest = () => parseArgs(argv);

        // Assert
        expect(underTest).toThrow("Unknown flag: --unknown-flag");
    });

    it("should handle --conf-files with an empty value gracefully", () => {
        // Arrange
        const argv = ["--conf-files="];

        // Act
        const result = parseArgs(argv);

        // Assert
        expect(result.confFiles).toEqual([]);
    });

    it("should parse --conf-files with a newline-separated value (multiline env var from GH Actions)", () => {
        // Arrange — simulates CONF_FILES env var with blank lines from false conditionals
        const argv = ["--conf-files=\npath/to/foo.conf\n\npath/to/bar.conf\n"];

        // Act
        const result = parseArgs(argv);

        // Assert
        expect(result.confFiles).toEqual([
            "path/to/foo.conf",
            "path/to/bar.conf",
        ]);
    });

    it("should parse --conf-files when value starts with a newline (first conditional was false)", () => {
        // Arrange — first conditional resolves to empty, so value starts with \n
        const argv = ["--conf-files=\npath/to/gcloud.conf\n\n"];

        // Act
        const result = parseArgs(argv);

        // Assert
        expect(result.confFiles).toEqual(["path/to/gcloud.conf"]);
    });
});

// ---------------------------------------------------------------------------
// validateDomain
// ---------------------------------------------------------------------------

describe("validateDomain", () => {
    it.each([
        ["github.com", true],
        ["api.github.com", true],
        ["*.foo.com", true],
        ["*.my-service.internal", true],
        ["single", true],
        ["a", true],
        ["bad domain", false],
        ["-bad.com", false],
        ["*.", false],
        ["", false],
        ["has space.com", false],
        ["has@symbol.com", false],
    ])("validateDomain(%s) === %s", (domain: string, expected: boolean) => {
        // Arrange — domain provided by it.each

        // Act
        const result = validateDomain(domain);

        // Assert
        expect(result).toBe(expected);
    });
});

// ---------------------------------------------------------------------------
// parseNameservers
// ---------------------------------------------------------------------------

describe("parseNameservers", () => {
    it("should extract a single non-loopback nameserver", () => {
        // Arrange
        const content = "nameserver 8.8.8.8\n";

        // Act
        const result = parseNameservers(content);

        // Assert
        expect(result).toEqual(["8.8.8.8"]);
    });

    it("should filter out loopback addresses", () => {
        // Arrange
        const content = "nameserver 127.0.0.1\nnameserver 127.0.0.53\n";

        // Act
        const result = parseNameservers(content);

        // Assert
        expect(result).toEqual([]);
    });

    it("should return only non-loopback entries from a mixed list", () => {
        // Arrange
        const content =
            "nameserver 8.8.8.8\nnameserver 127.0.0.53\nnameserver 1.1.1.1\n";

        // Act
        const result = parseNameservers(content);

        // Assert
        expect(result).toEqual(["8.8.8.8", "1.1.1.1"]);
    });

    it("should ignore non-nameserver lines", () => {
        // Arrange
        const content =
            "search foo.local\n# comment\nnameserver 10.0.0.1\ndomain foo.local\n";

        // Act
        const result = parseNameservers(content);

        // Assert
        expect(result).toEqual(["10.0.0.1"]);
    });

    it("should return empty array for content with no nameserver lines", () => {
        // Arrange
        const content = "search foo.local\n";

        // Act
        const result = parseNameservers(content);

        // Assert
        expect(result).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// parseSearchDomains
// ---------------------------------------------------------------------------

describe("parseSearchDomains", () => {
    it("should parse a single search domain", () => {
        // Arrange
        const content = "search foo.local\n";

        // Act
        const result = parseSearchDomains(content);

        // Assert
        expect(result).toEqual(["foo.local"]);
    });

    it("should parse multiple search domains from one line", () => {
        // Arrange
        const content = "search foo.local bar.local baz.internal\n";

        // Act
        const result = parseSearchDomains(content);

        // Assert
        expect(result).toEqual(["foo.local", "bar.local", "baz.internal"]);
    });

    it("should return empty array when no search line exists", () => {
        // Arrange
        const content = "nameserver 8.8.8.8\n";

        // Act
        const result = parseSearchDomains(content);

        // Assert
        expect(result).toEqual([]);
    });

    it("should ignore nameserver lines and only read search", () => {
        // Arrange
        const content = "nameserver 10.0.0.1\nsearch corp.internal\n";

        // Act
        const result = parseSearchDomains(content);

        // Assert
        expect(result).toEqual(["corp.internal"]);
    });
});

// ---------------------------------------------------------------------------
// parseGithubActionsDomains
// ---------------------------------------------------------------------------

describe("parseGithubActionsDomains", () => {
    it("should format full_domains as local-zone transparent entries", () => {
        // Arrange
        const meta = {
            domains: {
                actions_inbound: {
                    full_domains: ["actions.github.com", "api.github.com"],
                    wildcard_domains: [],
                },
            },
        };

        // Act
        const result = parseGithubActionsDomains(meta);

        // Assert
        expect(result).toContain(
            'local-zone: "actions.github.com" transparent',
        );
        expect(result).toContain('local-zone: "api.github.com" transparent');
    });

    it("should format wildcard_domains as local-zone transparent entries", () => {
        // Arrange
        const meta = {
            domains: {
                actions_inbound: {
                    full_domains: [],
                    wildcard_domains: ["*.actions.githubusercontent.com"],
                },
            },
        };

        // Act
        const result = parseGithubActionsDomains(meta);

        // Assert
        expect(result).toContain(
            'local-zone: "actions.githubusercontent.com" transparent',
        );
    });

    it("should return empty array when actions_inbound is missing", () => {
        // Arrange
        const meta = {domains: {}};

        // Act
        const result = parseGithubActionsDomains(meta);

        // Assert
        expect(result).toEqual([]);
    });

    it("should return empty array for null/undefined input", () => {
        // Arrange
        const meta = null;

        // Act
        const result = parseGithubActionsDomains(meta);

        // Assert
        expect(result).toEqual([]);
    });

    it("should handle missing wildcard_domains gracefully", () => {
        // Arrange
        const meta = {
            domains: {
                actions_inbound: {
                    full_domains: ["github.com"],
                },
            },
        };

        // Act
        const result = parseGithubActionsDomains(meta);

        // Assert
        expect(result).toEqual(['local-zone: "github.com" transparent']);
    });
});

// ---------------------------------------------------------------------------
// buildAllowlistLines
// ---------------------------------------------------------------------------

describe("buildAllowlistLines", () => {
    it("should always start with the deny-all rule", () => {
        // Arrange
        const searchDomains: string[] = [];
        const extraDomains: string[] = [];
        const githubLines: string[] = [];

        // Act
        const result = buildAllowlistLines(
            searchDomains,
            extraDomains,
            githubLines,
        );

        // Assert
        expect(result).toContain('local-zone: "." refuse');
    });

    it("should include search domains as transparent zones", () => {
        // Arrange
        const searchDomains = ["corp.internal"];
        const extraDomains: string[] = [];
        const githubLines: string[] = [];

        // Act
        const result = buildAllowlistLines(
            searchDomains,
            extraDomains,
            githubLines,
        );

        // Assert
        expect(result).toContain('local-zone: "corp.internal" transparent');
    });

    it("should include extra domains and strip wildcard prefix", () => {
        // Arrange
        const searchDomains: string[] = [];
        const extraDomains = ["*.example.com", "plain.com"];
        const githubLines: string[] = [];

        // Act
        const result = buildAllowlistLines(
            searchDomains,
            extraDomains,
            githubLines,
        );

        // Assert
        expect(result).toContain('local-zone: "example.com" transparent');
        expect(result).toContain('local-zone: "plain.com" transparent');
    });

    it("should include pre-formatted GitHub domain lines verbatim", () => {
        // Arrange
        const searchDomains: string[] = [];
        const extraDomains: string[] = [];
        const githubLines = ['local-zone: "actions.github.com" transparent'];

        // Act
        const result = buildAllowlistLines(
            searchDomains,
            extraDomains,
            githubLines,
        );

        // Assert
        expect(result).toContain(
            'local-zone: "actions.github.com" transparent',
        );
    });

    it("should deduplicate identical lines", () => {
        // Arrange
        const searchDomains = ["dup.internal"];
        const extraDomains = ["dup.internal"];
        const githubLines = ['local-zone: "dup.internal" transparent'];

        // Act
        const result = buildAllowlistLines(
            searchDomains,
            extraDomains,
            githubLines,
        );

        // Assert
        const occurrences = result
            .split("\n")
            .filter(
                (l: string) => l === 'local-zone: "dup.internal" transparent',
            ).length;
        expect(occurrences).toBe(1);
    });

    it("should end with a trailing newline", () => {
        // Arrange
        const searchDomains: string[] = [];
        const extraDomains: string[] = [];
        const githubLines: string[] = [];

        // Act
        const result = buildAllowlistLines(
            searchDomains,
            extraDomains,
            githubLines,
        );

        // Assert
        expect(result.endsWith("\n")).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// buildUnboundConf
// ---------------------------------------------------------------------------

describe("buildUnboundConf", () => {
    it("should include the provided upstream IP as a forward-addr", () => {
        // Arrange
        const upstreamIps = ["10.0.0.1"];

        // Act
        const result = buildUnboundConf(upstreamIps);

        // Assert
        expect(result).toContain("forward-addr: 10.0.0.1");
    });

    it("should always append Cloudflare fallback addresses", () => {
        // Arrange
        const upstreamIps = ["8.8.8.8"];

        // Act
        const result = buildUnboundConf(upstreamIps);

        // Assert
        expect(result).toContain("forward-addr: 1.1.1.1");
        expect(result).toContain("forward-addr: 1.0.0.1");
    });

    it("should include the allowlist include directive", () => {
        // Arrange
        const upstreamIps: string[] = [];

        // Act
        const result = buildUnboundConf(upstreamIps);

        // Assert
        expect(result).toContain('include: "/etc/unbound/allowlist.conf"');
    });

    it("should include multiple upstream IPs", () => {
        // Arrange
        const upstreamIps = ["10.0.0.1", "10.0.0.2"];

        // Act
        const result = buildUnboundConf(upstreamIps);

        // Assert
        expect(result).toContain("forward-addr: 10.0.0.1");
        expect(result).toContain("forward-addr: 10.0.0.2");
    });

    it("should use the given fallback IPs instead of Cloudflare", () => {
        // Arrange
        const upstreamIps = ["169.254.20.10"];

        // Act
        const result = buildUnboundConf(upstreamIps, ["9.9.9.9"]);

        // Assert
        expect(result).toContain("forward-addr: 9.9.9.9");
        expect(result).not.toContain("forward-addr: 1.1.1.1");
    });

    it("should forward only to the upstream when there are no fallback IPs", () => {
        // Arrange
        const upstreamIps = ["169.254.20.10"];

        // Act
        const result = buildUnboundConf(upstreamIps, []);

        // Assert
        expect(result.match(/forward-addr:/g)).toEqual(["forward-addr:"]);
    });

    it("should not list an IP twice when the upstream is also a fallback", () => {
        // Arrange
        const upstreamIps = ["1.1.1.1"];

        // Act
        const result = buildUnboundConf(upstreamIps);

        // Assert
        expect(result.match(/forward-addr: 1\.1\.1\.1$/gm)).toHaveLength(1);
    });

    it("should cap how long negative answers are cached", () => {
        // Arrange
        const upstreamIps = ["10.0.0.1"];

        // Act
        const result = buildUnboundConf(upstreamIps);

        // Assert
        expect(result).toContain(
            `cache-max-negative-ttl: ${UNBOUND_MAX_NEGATIVE_TTL_S}`,
        );
    });

    it("should expire a negative answer before the first DNS check retry", () => {
        // Arrange
        const maxNegativeTtlMs = UNBOUND_MAX_NEGATIVE_TTL_S * 1000;

        // Act
        const expiresBeforeRetry = maxNegativeTtlMs < VERIFY_RETRY_DELAY_MS;

        // Assert
        expect(expiresBeforeRetry).toBe(true);
    });

    it("should not enable unbound-control", () => {
        // Arrange
        const upstreamIps = ["10.0.0.1"];

        // Act
        const result = buildUnboundConf(upstreamIps);

        // Assert
        expect(result).not.toContain("remote-control:");
        expect(result).not.toContain("control-enable");
    });
});

// ---------------------------------------------------------------------------
// parseFallbackDns
// ---------------------------------------------------------------------------

describe("parseFallbackDns", () => {
    it.each([undefined, "", "   "])(
        "should default to Cloudflare for %j",
        (value) => {
            // Arrange

            // Act
            const result = parseFallbackDns(value);

            // Assert
            expect(result).toEqual(["1.1.1.1", "1.0.0.1"]);
        },
    );

    it.each(["none", "NONE", " none "])(
        "should return no fallback for %j",
        (value) => {
            // Arrange

            // Act
            const result = parseFallbackDns(value);

            // Assert
            expect(result).toEqual([]);
        },
    );

    it("should parse IPv4 and IPv6 addresses", () => {
        // Arrange
        const value = "9.9.9.9 2620:fe::fe\n149.112.112.112";

        // Act
        const result = parseFallbackDns(value);

        // Assert
        expect(result).toEqual(["9.9.9.9", "2620:fe::fe", "149.112.112.112"]);
    });

    it("should throw on a value that is not an IP address", () => {
        // Arrange
        const value = "1.1.1.1 dns.example.com";

        // Act
        const underTest = () => parseFallbackDns(value);

        // Assert
        expect(underTest).toThrow("dns.example.com");
    });
});

// ---------------------------------------------------------------------------
// loadAllowlistFile
// ---------------------------------------------------------------------------

function writeTempConf(content: string): string {
    const tmpFile = path.join(
        os.tmpdir(),
        `secure-network-test-${Date.now()}.conf`,
    );
    fs.writeFileSync(tmpFile, content, "utf8");
    return tmpFile;
}

describe("loadAllowlistFile", () => {
    it("should return domain entries, stripping comment lines and blank lines", () => {
        // Arrange
        const tmpFile = writeTempConf(
            "# This is a comment\ngithub.com\n\napi.github.com\n# another comment\nraw.githubusercontent.com\n",
        );

        // Act
        const result = loadAllowlistFile(tmpFile);

        // Assert
        expect(result).toEqual([
            "github.com",
            "api.github.com",
            "raw.githubusercontent.com",
        ]);
    });

    it("should strip inline comments", () => {
        // Arrange
        const tmpFile = writeTempConf("example.com # inline comment\n");

        // Act
        const result = loadAllowlistFile(tmpFile);

        // Assert
        expect(result).toEqual(["example.com"]);
    });

    it("should return empty array for a file with only comments and blank lines", () => {
        // Arrange
        const tmpFile = writeTempConf("# comment\n\n# another\n");

        // Act
        const result = loadAllowlistFile(tmpFile);

        // Assert
        expect(result).toEqual([]);
    });

    it("should read domains from the given file path", () => {
        // Arrange
        const tmpFile = writeTempConf("example.com\nother.org\n");

        // Act
        const result = loadAllowlistFile(tmpFile);

        // Assert
        expect(result).toEqual(["example.com", "other.org"]);
    });
});

// ---------------------------------------------------------------------------
// stripWildcard
// ---------------------------------------------------------------------------

describe("stripWildcard", () => {
    it.each([
        ["*.foo.com", "foo.com"],
        ["*.sub.example.org", "sub.example.org"],
        ["foo.com", "foo.com"],
        ["plain", "plain"],
        ["*", "*"],
    ])("stripWildcard(%s) === %s", (input: string, expected: string) => {
        // Arrange — input provided by it.each

        // Act
        const result = stripWildcard(input);

        // Assert
        expect(result).toBe(expected);
    });
});

// ---------------------------------------------------------------------------
// mapWithConcurrency
// ---------------------------------------------------------------------------

describe("mapWithConcurrency", () => {
    it("should return results in input order", async () => {
        // Arrange
        const items = [30, 10, 20];

        // Act
        const result = await mapWithConcurrency(
            items,
            2,
            async (ms: number) => {
                await new Promise((r) => setTimeout(r, ms));
                return ms * 2;
            },
        );

        // Assert
        expect(result).toEqual([60, 20, 40]);
    });

    it("should not run more than the limit at once", async () => {
        // Arrange
        let inFlight = 0;
        let maxInFlight = 0;
        const items = Array.from({length: 20}, (_, i) => i);

        // Act
        await mapWithConcurrency(items, 4, async () => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 1));
            inFlight--;
        });

        // Assert
        expect(maxInFlight).toBe(4);
    });

    it("should return an empty array for no items", async () => {
        // Arrange
        const fn = vi.fn();

        // Act
        const result = await mapWithConcurrency([], 4, fn);

        // Assert
        expect(result).toEqual([]);
    });

    it("should not call fn for no items", async () => {
        // Arrange
        const fn = vi.fn();

        // Act
        await mapWithConcurrency([], 4, fn);

        // Assert
        expect(fn).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// bundled github-meta.json
// ---------------------------------------------------------------------------

describe("bundled github-meta.json", () => {
    const loadBundled = () =>
        parseGithubActionsDomains(
            JSON.parse(
                fs.readFileSync(
                    path.join(
                        path.dirname(fileURLToPath(import.meta.url)),
                        "github-meta.json",
                    ),
                    "utf8",
                ),
            ),
        );

    it("should parse into a non-empty allowlist", () => {
        // Arrange

        // Act
        const result = loadBundled();

        // Assert
        expect(result.length).toBeGreaterThan(0);
    });

    it("should include github.com", () => {
        // Arrange

        // Act
        const result = loadBundled();

        // Assert
        expect(result).toContain('local-zone: "github.com" transparent');
    });
});

// ---------------------------------------------------------------------------
// verifyDomains
// ---------------------------------------------------------------------------

describe("verifyDomains", () => {
    const noSleep = () => Promise.resolve();

    it("should look up each domain once when all succeed", async () => {
        // Arrange
        const lookup = vi.fn(async () => true);
        const beforeRetry = vi.fn();

        // Act
        const result = await verifyDomains(["a.com", "b.com", "a.com"], {
            lookup,
            beforeRetry,
            sleep: noSleep,
        });

        // Assert
        expect(result).toEqual({failed: [], recovered: []});
        expect(lookup).toHaveBeenCalledTimes(2);
        expect(beforeRetry).not.toHaveBeenCalled();
    });

    it("should retry only the failed domains and report them as recovered", async () => {
        // Arrange
        const calls: Record<string, number> = {};
        const lookup = async (d: string) => {
            calls[d] = (calls[d] ?? 0) + 1;
            return d !== "flaky.com" || calls[d] >= 2;
        };
        const beforeRetry = vi.fn();

        // Act
        const result = await verifyDomains(["ok.com", "flaky.com"], {
            lookup,
            beforeRetry,
            sleep: noSleep,
        });

        // Assert
        expect(result).toEqual({failed: [], recovered: ["flaky.com"]});
        expect(calls).toEqual({"ok.com": 1, "flaky.com": 2});
        expect(beforeRetry).toHaveBeenCalledWith(["flaky.com"]);
    });

    it("should fail a domain after the given number of attempts", async () => {
        // Arrange
        const lookup = vi.fn(async (d: string) => d !== "bad.com");

        // Act
        const result = await verifyDomains(["ok.com", "bad.com"], {
            lookup,
            attempts: 3,
            sleep: noSleep,
        });

        // Assert
        expect(result).toEqual({failed: ["bad.com"], recovered: []});
        expect(lookup.mock.calls.filter(([d]) => d === "bad.com")).toHaveLength(
            3,
        );
    });

    it("should wait longer before each retry", async () => {
        // Arrange
        const sleep = vi.fn(() => Promise.resolve());

        // Act
        await verifyDomains(["bad.com"], {
            lookup: async () => false,
            attempts: 3,
            delayMs: 100,
            sleep,
        });

        // Assert
        expect(sleep.mock.calls).toEqual([[100], [200]]);
    });
});

// ---------------------------------------------------------------------------
// planExitCleanup
// ---------------------------------------------------------------------------

describe("planExitCleanup", () => {
    it.each([
        [0, false, false, "none"],
        [0, true, false, "none"],
        [0, true, true, "none"],
        [1, false, false, "none"],
        [1, true, false, "restore"],
        [1, true, true, "keep-lockdown"],
        [2, true, true, "keep-lockdown"],
        [1, false, true, "keep-lockdown"],
    ])(
        "exit %d, backed up %s, lockdown started %s: %s",
        (code, resolvConfBackedUp, lockdownStarted, expected) => {
            // Arrange
            const state = {resolvConfBackedUp, lockdownStarted};

            // Act
            const result = planExitCleanup(code, state);

            // Assert
            expect(result).toBe(expected);
        },
    );
});
