---
"secure-network": minor
---

Make DNS lockdown failures fail closed and end the job promptly instead of hanging it.

-   If setup fails after the DNS lockdown has started, keep the lockdown: the iptables/ip6tables rules stay, and `/etc/resolv.conf` stays pointed at Unbound (127.0.0.1) instead of being restored to the upstream. Before, the exit handler restored the upstream `/etc/resolv.conf` while the rules that block outbound DNS stayed, so no name resolved and the job ran until its timeout. Now, when Unbound is still answering (for example when only the final DNS check fails), allowlisted hosts such as GitHub still resolve, so later steps finish and the job ends promptly. If Unbound itself is not answering, DNS stays blocked and later steps can still stall. If setup fails before the lockdown starts, `/etc/resolv.conf` is restored as before.
-   Look up a domain that fails the final DNS check up to 3 times in total (2 retries, 2 s, then 4 s apart).
-   Cache negative answers (NXDOMAIN/NODATA) for at most 1 s (`cache-max-negative-ttl: 1`). Before, `cache-min-ttl: 3600` also kept a negative answer for an hour, so a retry could only read the cached NXDOMAIN.
-   Add the `fallback-dns` input: the resolver IPs that Unbound forwards to beside the system upstream. The default (`1.1.1.1 1.0.0.1`) keeps the current behavior; an empty value also means the default. Set it to `none` on runners whose own resolver is reliable (ARC/Kubernetes).
