---
"secure-network": minor
---

Make DNS lockdown failures fail fast instead of hanging the job.

-   If setup fails, delete the iptables/ip6tables rules that the action added (and restore `/etc/resolv.conf`, as before). Before, a failed setup left outbound DNS blocked, so later steps (artifact upload, runner status reports) could not resolve any name and the job ran until its timeout.
-   Retry a domain that fails the final DNS check up to 3 times (2 s, then 4 s apart). Before each retry, flush Unbound's cached answers for that domain through a local `unbound-control` socket, so a cached NXDOMAIN does not fail the retry.
-   Add the `fallback-dns` input: the resolver IPs that Unbound forwards to beside the system upstream. The default (`1.1.1.1 1.0.0.1`) keeps the current behavior. Set it to `none` on runners whose own resolver is reliable (ARC/Kubernetes).
