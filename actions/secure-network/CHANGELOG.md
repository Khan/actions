# secure-network

## 1.2.0

### Minor Changes

-   33182ba: Make DNS lockdown failures fail closed and end the job promptly instead of hanging it.

    -   If setup fails after the DNS lockdown has started, keep the lockdown: the iptables/ip6tables rules stay, and `/etc/resolv.conf` stays pointed at Unbound (127.0.0.1) instead of being restored to the upstream. Before, the exit handler restored the upstream `/etc/resolv.conf` while the rules that block outbound DNS stayed, so no name resolved and the job ran until its timeout. Now, when Unbound is still answering (for example when only the final DNS check fails), allowlisted hosts such as GitHub still resolve, so later steps finish and the job ends promptly. If Unbound itself is not answering, DNS stays blocked and later steps can still stall. If setup fails before the lockdown starts, `/etc/resolv.conf` is restored as before.
    -   Look up a domain that fails the final DNS check up to 3 times in total (2 retries, 2 s, then 4 s apart).
    -   Cache negative answers (NXDOMAIN/NODATA) for at most 1 s (`cache-max-negative-ttl: 1`). Before, `cache-min-ttl: 3600` also kept a negative answer for an hour, so a retry could only read the cached NXDOMAIN.
    -   Add the `fallback-dns` input: the resolver IPs that Unbound forwards to beside the system upstream. The default (`1.1.1.1 1.0.0.1`) keeps the current behavior; an empty value also means the default. Set it to `none` on runners whose own resolver is reliable (ARC/Kubernetes).

## 1.1.1

### Patch Changes

-   1644c20: Update the bundled GitHub Actions domains (`github-meta.json`).

## 1.1.0

### Minor Changes

-   eecb47a: Make setup faster.

    -   Read the GitHub Actions domains only from the bundled `github-meta.json`. Do not call the GitHub meta API. Unauthenticated calls from shared egress IPs got HTTP 403, and the retries took up to 18.5 s. A weekly workflow runs `gen-github-meta.sh` and opens a PR when the domains change.
    -   Remove the DNS cache prewarm.
    -   Run the final DNS check in parallel (16 lookups at a time).
    -   Start the script with `execFileSync` (no shell), so input values cannot inject commands. The shell does not expand `$VAR` in `conf-files` and `extra-domains` now. Use a GitHub expression or an absolute path.

## 1.0.4

### Patch Changes

-   4bdf82b: Fix intermittent DNS failures on GitHub-hosted runners caused by /etc/resolv.conf being a symlink to a tmpfs file managed by systemd-resolved. chattr +i is a no-op on tmpfs, so systemd-resolved could overwrite the file after setup. The symlink is now removed before writing, creating a real file on /etc (ext4) that chattr can lock.

## 1.0.3

### Patch Changes

-   907b1aa: Run apt-get update before installing packages to ensure package lists are current.

## 1.0.2

### Patch Changes

-   de6a3cb: Improve secure-network logging.

## 1.0.1

### Patch Changes

-   38786a6: A bug fix to handle multi-line inputs better.

## 1.0.0

### Major Changes

-   652acb0: Remove errant comment, bump major version.

## 0.2.0

### Minor Changes

-   dbf9aeb: Add secure-network shared GitHub Action for DNS firewall setup
