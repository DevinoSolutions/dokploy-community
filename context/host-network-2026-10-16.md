# devino-first host network probe, 2026-10-16 (T-2642, T-2657)

Strictly read-only investigation over `ssh devino-first`. Nothing was applied. No process argv, env vars, DB containers or lead-gen stacks were touched. Wifi passwords and the swarm CA material are not reproduced here.
Legend: PROVEN = seen directly in command output. INFERENCE = reasoned from evidence, not demonstrated.

Boot under study (boot 0): 07:22:11Z kernel/systemd, dockerd start 07:23:03Z, `Daemon has completed initialization` 07:25:44Z. Previous boots for comparison: boot -1 (2026-10-14 18:03Z to 2026-10-16 07:21Z).

---------------------------------------------------------------------------

## Task A (T-2642): stale swarm advertise address

### Evidence

Correction to the task brief: the stale address is **192.168.2.180**, not .80.

```
docker info (Swarm, trimmed): NodeAddr=192.168.2.180 LocalNodeState=active ControlAvailable=true
  RemoteManagers=[{Addr 192.168.2.180:2377}] Nodes=1 Managers=1 DataPathPort=4789 DefaultAddrPool=10.0.0.0/8
docker node inspect self: Status={"State":"ready","Addr":"192.168.2.180"} ManagerStatus={"Leader":true,"Reachability":"reachable","Addr":"192.168.2.180:2377"}
docker network inspect ingress: Peers=[{"Name":"303d0f019071","IP":"192.168.2.180"}]

ip -br addr (physical only):
  enp6s0  UP  192.168.2.16/24 metric 100      (DHCP via systemd-networkd, netplan 50-cloud-init.yaml: dhcp4: true)
  wlp7s0  UP  192.168.2.93/24                 (NetworkManager, wifi profile, dynamic, lease ~2.8 days left)
ip route: default via 192.168.2.1 dev enp6s0 metric 100 ; default via 192.168.2.1 dev wlp7s0 metric 600 ; 192.168.2.0/24 on BOTH nics
ip addr | grep -c 192.168.2.180  -> 0        (address is on no local interface)
ip neigh: 192.168.2.180 dev enp6s0 FAILED    (nobody on the LAN answers ARP for it)
daemon.json: no advertise/listen/data-path settings (docker chose the address at swarm init)
netplan: enp6s0 dhcp4 true; two saved wifi profiles (passwords redacted); no static addresses anywhere
DHCP lease on enp6s0: ADDRESS=192.168.2.16 SERVER=192.168.2.1, lease lifetime ~13 years (router hands out effectively permanent leases)
```

Boot 0 swarm timeline (docker journal, noise filtered):

```
07:22:12  enp6s0 link up (tailscaled sees no addresses yet)
07:23:03  enp6s0 has 192.168.2.16 (first tailscaled LinkChange with an address); dockerd starts same second
07:24:11  swarm manager "Listening for connections [::]:2377"
07:24:12  agent: manager selected for new session: {mdv9... 192.168.2.180:2377}
07:24:13  raft: became leader at term 43 (single voter, 1 s after listen)
07:24:15  agent: session failed ... dial tcp 192.168.2.180:2377: connect: no route to host      <-- stale address hit
07:24:15  agent: manager selected for new session: { }  (local), worker registered 07:24:15.387  (3 s after first try)
07:24:15  Initializing Libnetwork Agent advertise-addr=192.168.2.180 local-addr=192.168.2.180 data-path-addr=(empty)
07:24:42 to 07:25:33  53x "failed to start swarm container ... attaching to network failed, make sure your network options are
                       correct and check manager logs: context deadline exceeded"
07:25:44  Daemon has completed initialization / API listen   (2m41s after dockerd start)
```

Boot -1 (2026-10-14) shows the identical pattern: same `no route to host` to .180 at 18:04:34, libnetwork agent on .180, then 40 attach failures 18:05:17 to 18:05:49, daemon init done 18:05:51 (2m04s after start). So this is recurring, not a one-off.

### Root cause

- PROVEN: the swarm advertise address (control plane AND libnetwork gossip/data-path) is 192.168.2.180, an address no interface holds and nobody on the LAN owns. The host has been .16 (wired) and .93 (wifi) in all inspected boots. The swarm was created 2026-02-21; the address most likely changed after that. The host is also dual-homed on one subnet (two defaults), which is why a future `swarm init` without `--advertise-addr` would refuse ("multiple addresses").
- PROVEN: the stale address costs about 3 s at boot (one failed dial, then the agent falls back to the local manager and registers). The manager itself was leader 1 s after listening.
- PROVEN: it does not currently break anything observable: single node, so gossip peers and VXLAN peers are only itself; routing mesh and VIPs are local.
- INFERENCE (not proven): the 53 attach timeouts (07:24:42 to 07:25:33) are NOT caused by the stale address. Reason: the agent session was registered on the local manager by 07:24:15, and attach requests ride that session, so they never dial .180. The 30 s-class deadlines look like manager-side network allocation or reconcile load while about 100 restarting containers all attach at once on a 2m41s daemon init. The stale address did not plausibly slow manager readiness beyond ~3 s. The real boot cost is daemon init plus attach contention, which is T-2620's lane (t2620-boot-order). To settle it: after any change below, compare the journal for `no route to host` (should vanish) versus the attach-failure window (will likely remain).
- Contributing hazard (PROVEN): `Dispatcher HeartbeatPeriod` and raft are fine; no heartbeat errors in the journal for this boot.

### Proposals, ranked (lowest risk and highest value first)

1. **Alias the advertised address onto the host (netplan secondary IP).** Add `addresses: [192.168.2.180/24]` to enp6s0 in `/etc/netplan/50-cloud-init.yaml` (dhcp4 stays true; netplan supports static plus DHCP on one NIC). Makes .180 locally owned so the dial and gossip addr resolve; no swarm or docker change, no restart.
   - Test first without persistence: `ip addr add 192.168.2.180/24 dev enp6s0` (no reboot survival), then check `docker node inspect self` reachability and the next reboot with the netplan line.
   - Apply with `netplan try` (auto-reverts in 120 s if SSH drops).
   - Risk: low. If the router ever leases .180 to another device you get an address conflict (ARP is empty today); mitigate with a router DHCP exclusion for .180. Does not make the cluster robust if the primary address changes.
   - Rollback: delete the line and `netplan apply`, or `ip addr del 192.168.2.180/24 dev enp6s0`.
2. **DHCP reservation for 192.168.2.16 on the router (and a note to drop or deprioritize the duplicate wifi path).** Protects the real address against drift. Zero host risk. Does not fix the stale advertise. Rollback: delete the reservation. Optional host-side equivalent: static enp6s0 in netplan (`netplan try`; risk: wrong gateway/DNS locks out SSH, hence try-with-timeout).
3. **`docker swarm init --force-new-cluster --advertise-addr 192.168.2.16 --listen-addr 192.168.2.16:2377`** (maintenance window). Keeps cluster state (services, networks, secrets) because it is the documented single-manager recovery; re-advertises correctly. Variant: advertise a DHCP-independent address (a `dummy0` /32 outside 10.240.0.0/12) so it never goes stale again; that needs its own netplan stanza and a scratch test first. Not tested here.
   - Risk: medium to high. Restarts the swarm manager and re-initializes the libnetwork agent on a host carrying ~100 services/containers, the exact load that already produces attach timeouts; Dokploy itself runs in this swarm. Must follow the standing rule: deploy queue empty twice, `pg_dump` first, no deploy in flight (see memory no-self-deploy-while-queue-busy).
   - Rollback: no clean rollback after the fact; restore by re-running the same command with `--advertise-addr 192.168.2.180` only if .180 is aliased (option 1), or from the pg_dump plus the swarm state backup (`/var/lib/docker/swarm` tarball taken while docker is stopped, which is itself an outage).
4. **Demote/re-join: not viable.** The only manager cannot be demoted, and `docker swarm leave --force` followed by `init` destroys every service. Do not do this.

### Recommendation (Task A)

Treat the stale address as hygiene, not the boot-delay cause: it costs ~3 s per boot. Do option 1 (netplan alias with `netplan try`) plus option 2 (router reservation) when Amin approves host-wide changes; both avoid touching swarm. Do not do option 3 unless the cluster is ever extended to a second node, and then only in a maintenance window with the queue-empty gate. Chase the 53 attach timeouts under T-2620, not here.

---------------------------------------------------------------------------

## Task B (T-2657): Traefik/Tailscale :443 race at boot

### Evidence

```
systemctl cat boot-traefik-fix.service
  After=docker.service tailscaled.service, Wants=docker.service tailscaled.service
  Type=oneshot, ExecStart=/usr/local/bin/boot-traefik-fix.sh, RemainAfterExit=yes, TimeoutStartSec=300, WantedBy=multi-user.target
/usr/local/bin/boot-traefik-fix.sh (root, 2026-09-22), `set -euo pipefail`:
  1 systemctl stop tailscaled
  2 wait up to 15 s for no listener on :443
  3 if ! docker service update --force dokploy-traefik 2>&1 | tee /dev/stderr | logger -t ...; then
        log ERROR "docker service update failed - retrying once after 5s"; sleep 5; docker service update --force dokploy-traefik ...
  4 wait up to 60 s for a running traefik task AND a :443 listener
  5 systemctl start tailscaled; does NOT re-enable Serve on 443 (2026-09-22 outage note)
```

Journal of the unit, boot 0 (distinct lines):

```
07:25:44  Stopping tailscaled to release port 443...
07:26:05  Port 443 free after 14s. / Force-updating dokploy-traefik service...
07:26:05  tee: /dev/stderr: No such device or address                    <-- tee bug
07:26:05 to 07:26:30  165x "1/1: no suitable node (host-mode port already in use on 1 node)" (spans both updates, last at 07:26:57)
07:26:35  verify: Service dokploy-traefik converged                      <-- first update SUCCEEDED
07:26:35  ERROR: docker service update failed - retrying once after 5s   <-- false failure (pipefail + tee exit 1)
07:26:40  second `docker service update --force` starts (stop-first kills the converged traefik)
07:27:02  service update paused: update paused due to failure or early termination of task aexis3zh26...
07:27:41  Traefik running and bound to 443 after 38s. / Starting tailscaled... / Done.
```

Traefik task history (`docker inspect <task>` timestamps only):

```
92m2ui5hxnns created 07:27:01.9 failed 07:27:10.2   Bind for 0.0.0.0:80 failed: port is already allocated
qp1k6awfbprh created 07:27:10.2 failed 07:27:17.6   Bind for :::80 failed: port is already allocated
1xv2ugjow4pb created 07:27:17.6 failed 07:27:25.1   Bind for 0.0.0.0:80 failed: port is already allocated
lkgj7xa0hfu5 created 07:27:25.2 failed 07:27:33.4   Bind for 0.0.0.0:80 failed: port is already allocated
nn430bbj7zf0 created 07:27:33.5 running 07:27:40.6  (current, still Running)
```

Docker journal at the same time: `Failed to allocate port: Bind for 0.0.0.0:80 failed: port is already allocated` at 07:27:01 and 07:27:09, plus `Failed to remove endpoint after join error ... endpoint with name gateway_... already exists in network docker_gwbridge`, and 07:26:28 to 07:26:57 sbJoin lines show traefik tasks joining ingress/dokploy-network twice (task mq6sg8... at 07:26:28, again 07:26:57).

Current state:

```
ss -ltn (name only): 0.0.0.0:80/443 and [::]:80/443 -> docker-proxy ;  100.109.21.40:8443/8444/8445 -> tailscaled ; no tailscaled listener on 443/80
tailscale serve status --json: TCP ports 8443, 8444, 8445 only (proxies to 127.0.0.1:3000, :18444, :18445); NO 443
tailscaled journal boot 0, 07:23:08: "listening on 100.109.21.40:8443/8444/8445" and the v6 equivalents; no 443 listener at any point
docker service dokploy-traefik: Replicated 1, ports 80 host, 443 host, 8080 ingress; UpdateConfig order=stop-first, failureAction=pause, monitor 5 s;
  RestartPolicy any, delay 5 s; placement node.role==manager.  (it is a swarm service, not a plain container)
```

### Root cause

- PROVEN: Tailscale is not racing for :443 on this host any more. Serve on 443 was removed 2026-09-22; tailscaled listened only on :8443-8445 at boot, and the serve config has no 443. The 2026-09-22 premise ("tailscale's 100.x:443 bind blocks Traefik's 0.0.0.0:443") does not show up in today's evidence: every Traefik task failure was `Bind for ...:80 ... port is already allocated` (Docker's own allocator, port 80), not an EADDRINUSE on 443 and not Tailscale.
- PROVEN: **the script's own bug extended the outage.** `tee /dev/stderr` fails under systemd (stderr is a journal socket, not a tty/file), and with `pipefail` the whole pipeline returns non-zero even though `docker service update --force` succeeded. The script logged a false "update failed", then ran a SECOND `--force` update at 07:26:40, 5 s after the first had converged at 07:26:35 with Traefik running. Stop-first killed the healthy Traefik; the replacement then failed four times (port 80 still allocated) until 07:27:33. Net avoidable downtime about 60 s (07:26:40 to 07:27:40) on top of the ~30 s first update.
- INFERENCE: why :80 stayed "already allocated" for ~50 s after the stop: the killed task's container teardown (it was joined to ~15 compose networks plus ingress and dokploy-network, each leave taking a second or more) still held Docker's port allocation and the gateway endpoint name, so back-to-back replacement tasks collided (consistent with `endpoint with name gateway_... already exists`). Not proven; I did not inspect the old container.
- INFERENCE: `host-mode port already in use on 1 node` is the swarm scheduler's own view that a previous Traefik task still owned the node's host ports (a task from the swarm's own restore at 07:24 plus the one the script asked for); it is not a kernel bind error.
- UNKNOWN: what exactly held :443 for the 14 s in step 2 (07:25:44 to 07:25:58) before `Port 443 free`. tailscaled had no 443 listener, so it was probably a docker-proxy from a swarm-restored Traefik task coming up/going down (inference).
- Side effect (PROVEN): the script stops tailscaled at every boot from 07:25:44 to 07:27:41, i.e. about 2 minutes with no tailnet access (SSH over the tailnet, dashboard host devino-first.basa-ulmer.ts.net:8443).
- Ordering note (PROVEN): the unit fires only when docker.service is ready (07:25:44), the same second the daemon finished its 2m41s initialization, so it always runs into the post-restore chaos. Swarm had already been trying to schedule Traefik since 07:24:12.

### Proposals, ranked

1. **Fix the script's control flow (smallest change, removes the proven bug).** Replace the `tee` pipeline with logging that does not depend on stderr being a file, and decide success from the docker exit code, not the pipe:
   ```
   if docker service update --force dokploy-traefik >/tmp/traefik-update.log 2>&1; then log "update ok"; else log ERROR ...; fi
   logger -t "$LOG_TAG" -f /tmp/traefik-update.log      # or: ... 2>&1 | logger -t "$LOG_TAG"; rc=${PIPESTATUS[0]}
   ```
   Also never retry a forced update blindly: before the retry (and before step 3), check `docker service ps dokploy-traefik --filter desired-state=running` for a task in `Running` and a docker-proxy on :443, and skip if healthy. Add `--detach=false` timeouts only after that.
   - Risk: low; the script is a oneshot that only runs at boot. Test with `bash -n` and a dry run that replaces `docker service update` with `echo`.
   - Rollback: restore `/usr/local/bin/boot-traefik-fix.sh` from a `.bak` copy made before editing (cp to /root/boot-traefik-fix.sh.bak-2026-10-16).
2. **Make the script idempotent and stop touching tailscaled.** Since Serve no longer uses 443, drop step 1 (stop tailscaled) and step 5; the unit becomes "wait for docker, wait up to N s for Traefik to be Running, and only if it is not, do one `--force` update". That also removes the ~2 min tailnet outage at every boot. Add a guard instead of a stop: `ExecStartPre` (or a check in the script) that fails loudly if `tailscale serve status --json` contains a `"443"` TCP key, which is the actual 2026-09-22 failure mode.
   - Risk: medium-low. If someone re-enables Serve on 443 later the race returns, hence the guard. Needs one reboot (Amin's call) to observe; can be rehearsed by running the script manually with docker service ps read-only.
   - Rollback: copy back the `.bak` script; `systemctl daemon-reload` only if the unit file was touched.
3. **Unit ordering tweaks (After=/Before=).** Only valuable together with 1 or 2. `After=docker.service` already exists. Ordering against tailscaled is moot if tailscaled is not stopped. Adding `Before=` does not help: the slow part is dockerd init, not unit ordering. A `TimeoutStartSec` of 300 is enough (observed 117 s).
4. **Bind Tailscale Serve to the tailnet IP only.** Already the case: tailscaled binds `100.109.21.40:844x` only, never 0.0.0.0. No action; nothing to change here. (Binding 443 on the tailnet IP would itself conflict with Traefik's 0.0.0.0:443, which is the point of the 2026-09-22 note.)
5. **Service-level: switch Traefik to `--update-order stop-first` with a longer `--update-failure-action`?** It already is stop-first; the pause at 07:27:02 came from the failures above. Changing Dokploy-managed service spec is out of scope and riskier (Dokploy rewrites it); not recommended.

### Recommendation (Task B)

Do proposal 1 now (it fixes the only PROVEN defect and cuts the avoidable ~60 s outage), then proposal 2 once Amin approves a reboot to verify, which also ends the boot-time tailnet outage. Leave Serve off 443 and add the guard. Do not spend effort on Tailscale bind changes: Tailscale is not what blocked Traefik today. The residual ~30 s first-update time and the :80 "already allocated" collisions come from Docker container teardown/attach contention during post-restore load (shared root with Task A's attach timeouts and T-2620).

---------------------------------------------------------------------------

## Cross-task note

Both tasks share one root symptom: after a reboot dockerd takes 2m41s to finish initialization because ~100 restarting containers contend on swarm network attach (53 timeouts today, 40 on 10-14). Neither the stale advertise address (~3 s) nor Tailscale (not on 443) explains it. The avoidable loss specific to today was the script's false-failure second `--force` update (~60 s of Traefik downtime).

## Commands run (all read-only)

`docker info/node inspect/network inspect/service ps/service inspect/inspect <task> --format <timestamps only>`, `ip -br addr`, `ip route`, `ip neigh`, `networkctl status`, `nmcli -t dev`, `cat /etc/netplan/*.yaml` (passwords sed-redacted), `cat /run/systemd/netif/leases/*` (address lines only), `journalctl -u docker|boot-traefik-fix|tailscaled`, `systemctl cat|show|status`, `tailscale serve status [--json]`, `tailscale status --self --peers=false`, `ss -ltnp` (local addr + process name only), `docker ps --format`. No argv/env printed.
