# T-2299 builds concurrency, 2026-10-16

Status: NOT CHANGED. webServerSettings.buildsConcurrency stays at 2. No tool call that writes was made.

## Why it was not raised
Amin's 10-07 decision (go to 3+ while the build server has headroom) is conditional on headroom. At 04:58-05:03Z devino-third had none:

| Metric (devino-third, 32 threads) | Guide | Seen |
|---|---|---|
| load1 | < 22 (0.7x nproc) | 25-35 |
| IO PSI some avg60 | low | 30.5 at 04:58Z, 19.6 and 15.3 at 05:01Z and 05:03Z |
| IO PSI full avg60 | low | 24.2, then 10.3, then 11.3 (avg300 still 16-24) |
| vmstat wa | low | 11-25%, 120 s means 12.6 and 10.2 |
| D-state procs | no pile-up | 0-6 |
| RAM available | >= 30% | 107 GiB of 128 (84%) |
| disk / | >= 25% free | 83% free (2.9T), inodes 12% |
| cpu PSI some avg60 | n/a | 14.6 |

Cause: the CI slot controller keeps 6 runners and 1 large slot on devino-third (log /var/log/ci-slot-controller.log: runner-slot=6, load1 ~30, io_full60 ~25), so the box is already IO-bound before any deploy build. dm-0 was 100% util at ~320 MB/s writes. Docker build cache is 95 GB (92 GB reclaimable), which is not a space problem.

History that applies:
- 10-11: IO was the binding constraint. io full avg60 hit 51.7 once at concurrency 6 and held 20-36 at 5.
- 10-14 09:41Z: Amin lowered 5 -> 2 via the Postify chat (T-1869, IN_REVIEW) after BuildKit "frontend grpc server closed unexpectedly" hit two Postify prod deploys while other apps were building. The note says not to raise it back on our own.

Queue at 04:59Z: 2 active, about 59 waiting, all in the LOCAL lane ("server":false), oldest waiting about 2.6 h. The two active were stealthly (xDgPZ...) and the Facebook creator app (J__4Y...). I could not split the waiting jobs into "builds on devino-third" versus "builds locally on devino-first": that needs per-app buildServerId, and application-one is off limits (it returns env). Per Amin's 10-07 rule, git apps and 51 composes build on devino-third; the unknowns are docker-source apps and the 4 Syncara apps.

## Code check (v0.30.8-community.29)
Files: apps/dokploy/server/api/routers/settings.ts, queues/concurrency.ts, queues/in-memory-queue.ts.
- Knob: MCP settings-updateBuildsConcurrency = tRPC settings.updateBuildsConcurrency. It calls updateWebServerSettings({buildsConcurrency}) and audit(). adminProcedure, self-hosted only, range 1-100.
- Partition: getPartition(data) = data.serverId ?? "__local__". The deploy target decides the lane, not buildServerId. The LOCAL lane reads webServerSettings.buildsConcurrency; other lanes read server.buildsConcurrency. So the per-server setting does not affect these jobs.
- (a) Live without restart: yes. drainPartition awaits resolveConcurrency(key) (a DB read) on every scheduling tick. Ticks happen when a job is added or finishes, so a raise takes effect at the next queue event, not instantly.
- (b) Jobs disturbed: no. The mutation never touches the queue. Running jobs continue, waiting jobs stay in place, nothing is restarted, dropped or re-run. Lowering is also safe: running jobs above the new cap finish; only new starts are held back.
- settings-getWebServerSettings was not called: the schema has sshPrivateKey and a token column.
- Gotcha from 10-10: the MCP tool once returned UNAUTHORIZED and the value was set by DB write. Not tested this time because nothing was written, and SQL is out of scope for this task.

## Main Build Server (z23s7X5TGtmf0VRFc3Q43, 192.168.2.217)
- server-buildServers lists it next to "devino-third Build Server" (saZ6E_4nv0Ue2nUdm2GOi, 192.168.2.229). server-all returns UNAUTHORIZED, so there is no status read. Per Amin's 10-07 note it is devino-second (k3s control plane) and no app uses it. I did not verify app usage (application-one is forbidden).
- Read-only SSH to devino-second: 28 threads, load 21.8 / 28.3 / 32.2, RAM available 99 GiB of 126, / 37% used (2.2T free), IO PSI some avg60 18.7 and avg300 13, D-state 12, cpu PSI some 12. It runs 11 CI runners (slot controller: runner-slot=12 nightly-slot=4), 4 containers, Docker 29.6.1. Two NVMe disks (3.6T + 1.8T).
- Verdict: it has disk and RAM, but it is as loaded as devino-third and doubles as the k3s control plane, so I would not move builds there without a CI slot cut.
- What it would and would not help: moving an app's buildServerId there spreads where the build runs (IO and CPU), but adds no queue slot, because lanes follow the deploy target (devino-first = LOCAL). Slots come only from buildsConcurrency. It also needs the localhost:5000 registry SSH tunnel that devino-third has (dokploy-registry-tunnel.service), which devino-second lacks. Not done; report only.

## devino-first (light check, 04:59Z)
Load 6.2, RAM available 108 GiB of 223, / 31% used, IO PSI full avg60 0.53, memory PSI 0. Not a constraint for 3.

## Rollback
Not needed (no change). If it is raised later: settings-updateBuildsConcurrency {buildsConcurrency: 2}.

## What to watch / options
- To get more throughput without touching the shared IO, cut the CI runner slot count on devino-third first (CI and builds share the NVMe). Then 3 would be reasonable; re-run these checks.
- If Amin wants 3 anyway: set 3, sample every 5 min (devino-third io full avg60 > 40 sustained, wa > 30%, D-state > 15, or any BuildKit "frontend grpc server closed" error means step back to 2 at once). Per T-1869, watch Postify prod deploys.
- Dropping covered duplicate waiting jobs (the 10-11 dedupe approach; not done here, no queue cleaning allowed) is the other lever: many waiting entries are repeats for the same app (t8NGdr7f x5, OvVxRvxt x4, xDgPZnW x4).
- Registry and BuildKit cache: 92 GB reclaimable build cache on devino-third; pruning is a separate decision.

## Addendum: 30-minute sampling window (05:04Z-05:37Z) and ci-slot-controller

Result: the "two samples in a row with IO full avg60 < 15, load1 < 26, D-state low" bar was never held. Stayed at 2. (A note in Amin's memory file, added during this task, says he stood the raise down and that any change is his call; this matches.)

devino-third, 30 s samples (load1 / IO PSI full avg60 / IO some avg60 / D-state count):
- 05:09-05:13Z: load 15-32, full 14-19, some 16-22, D 1-10.
- 05:14-05:21Z: load 22-53, full 18-34, some 24-45, D up to 27 at 05:17:54Z (the worst point: load 50.6, full 31.6).
- 05:22-05:27Z: load 17-39, full 9-21, some 17-28, D 0-9.
- 05:28-05:32Z: load 17-31, full 7.7-12, some 12-21, D 0-9. This was the only quiet stretch (about 5 min), and load1 was still above 26 for part of it.
- 05:33-05:37Z: load 17-35, full 14-29, some 20-37, D 0-9.
- Disk space never moved (17% used), RAM available stayed about 107 GiB, memory PSI about 0, CPU PSI some avg60 2.5-15.

So devino-third's IO swings between calm and stalled-ish (full 28-34) inside minutes, driven by CI bursts. Adding 1-2 more concurrent deploy builds on top would push the troughs up and the peaks past the 10-11 levels.

BuildKit "frontend grpc server closed unexpectedly" check: not run, because no build was added at 3 and nothing was changed. If a raise happens later: `grep -c "frontend grpc server closed" /etc/dokploy/logs/<app>/*` on devino-third, never printing log lines.

### ci-slot-controller (read-only look; nothing changed)
- What: a systemd oneshot (`ci-slot-controller.service`, fired every 30 s by `ci-slot-controller.timer`) that runs `/usr/local/bin/ci-slot-controller.sh` as root on devino-third (a k3s agent; the script header still says devino-second). It re-advertises the GitHub Actions runner "slots" (`devino.ca/runner-slot`, `nightly-slot`, `large-slot`) on the node through kubectl. Lowering a slot never kills a running pod; it only stops the next one being admitted.
- Owner and config: repo DevinoSolutions/runner-infra (runbook.md; PR #68 carved devino-third for Dokploy builds). Live overrides: `/etc/default/ci-slot-controller`. Log: `/var/log/ci-slot-controller.log`.
- Caps on devino-third: RUNNER_SLOTS=10, RUNNER_SLOTS_MIN=6, RUNNER_SLOTS_MAX=10, NIGHTLY_MAX=4, LARGE_SLOTS=1, MAIN_DYNAMIC=1 (pool follows headroom between 6 and 10).
- IO back-off: yes. MAIN_IO_FULL_HIGH=15 (lower the pool at IO full avg60 >= 15) and MAIN_IO_FULL_LOW=5 (raise only when under 5). It also lowers at CPU >= 90% and memory < 8 GiB.
- Why it does not help the deploy queue: the floor is 6 (RUNNER_SLOTS_MIN, "floor == budget" strand rule), and during the window the pool sat at 6 with `decision=hold:no-headroom` while IO full still ran 8-34. So CI is already at its minimum and still takes most of the NVMe.
- Option for Amin (not done): lowering RUNNER_SLOTS_MIN/MAX in `/etc/default/ci-slot-controller` (and the matching scale-set maxRunners in runner-infra, or runners stay Pending) would trade CI concurrency for deploy-build IO. Moving CI off devino-third would free the most.

## Final state and decision pack (stand-down by Amin)

Amin's direct order: do not change buildsConcurrency; his 10-14 note (T-1869) is newer than the 10-07 decision, so any change is his call. It stayed at 2 the whole time. Nothing was ever set to 3, so there is nothing to roll back. (The team-lead's earlier go-ahead for option A arrived and was then superseded by this stand-down; no write was made in between.)

### Readings (UTC, 2026-10-16)
devino-third (32 threads, 128 GiB):
| Time | load1/5/15 | IO some avg60/avg300 | IO full avg60/avg300 | CPU some avg60 | mem some avg60 | wa (vmstat) | D-state | RAM avail | / used |
|---|---|---|---|---|---|---|---|---|---|
| 04:58 | 30.4 / 31.8 / 28.1 | 30.5 / 29.8 | 24.2 / 24.1 | 14.6 | 1.9 | 11-25% | 5 | 107 GiB | 17% |
| 05:01 | 33.8 / 31.3 / 28.4 | 19.6 / 25.3 | 10.3 / 18.1 | n/a | n/a | 12.6% (120 s mean) | 6 | n/a | 17% |
| 05:03 | 25.4 / 28.7 / 27.9 | 15.3 / 22.1 | 11.3 / 16.2 | n/a | n/a | 10.2% (120 s mean) | 0 | n/a | 17% |
| 05:05 | 20.7 / 26.6 / 27.2 | 11.6 / 19.3 | 8.7 / 14.1 | n/a | n/a | n/a | 3 | n/a | 17% |
| 05:09 | 20.6 / 22.9 / 25.4 | 22.9 / 21.1 | 18.9 / 17.1 | 2.5 | 0.0 | 11.9% (230 s mean) | 2 | 107 GiB | 17% |
30 s samples 05:09-05:37 are summarised in the addendum above: IO full avg60 7.7-34, load1 15-53, D-state 0-27 (peak 05:17:54Z).
Driver: the CI slot controller keeps 6 runners and 1 large slot on devino-third (ARC runners share the NVMe and docker data). The controller was at its floor (decision=hold:no-headroom) and still io_full60 ran 8-34. Deploy builds (2 active) add on top; dm-0 showed 100% util at about 320 MB/s writes on sda/sdb/sdc/sdd and nvme0n1.
devino-first (04:59Z): load 6.2 / 7.0 / 7.9, RAM available 108 GiB of 223 (swap full 32 GiB, which is old), / 31% used, IO PSI some 0.7 / full 0.5, memory PSI 0. Not a constraint.
Comparison with history:
- 10-10/11: at concurrency 6, devino-third IO full avg60 hit 51.7 (08:37Z), at 5 it held at 20-36 avg300; CPU and RAM never limited. Today's CI-only background already reaches full avg60 24-34 at times.
- 10-14 09:41Z: lowered 5 -> 2 (T-1869) after BuildKit "frontend grpc server closed unexpectedly" hit two Postify prod deploys while other builds ran at once.

### Queue analysis
- At 04:59Z: 2 active (stealthly xDgPZ..., Facebook creator J__4Y...), about 59 waiting, oldest active enqueued about 2.8 h before, oldest waiting about 2.6 h. Amin's later number: 47 waiting, 2 active, since about 12 duplicates were cleared by their owners.
- Every job is in the LOCAL lane (queue payload serverId empty / "server":false), so the per-server buildsConcurrency (devino-third row, 1/3/1 on the remote rows) does not gate any of them; only the host-wide setting does.
- Duplicates seen at 04:59Z (units with several waiting jobs; recorded, none touched; cleanQueues is all-or-nothing per unit and other projects' queues are not ours to clean): compose t8NGdr7fPsNbGd3yjEQvi x5 (jobs 568, 544, 541, 523, 499), compose OvVxRvxtC5CMo27plZJDo x4 (572, 550, 540, 515), application xDgPZnW12d9-CFEe9Hi0- x3 waiting + 1 active (537, 514, 501; 496 active), compose pyRiMShmZMQSdK1hWsvcO x3 (557, 554, 507), compose 3J2sFFbDmU8XHiJVkhwB4 x2 (559, 532), application 2Lq01kmF8-xfCL1Uc24nU x2 (558, 531), compose p4tgV3eQCZp_JgzCLDZkW x2 (569, 512), compose fmCfUx3U2iXtOeBv_yVTm x2 (560, 506), compose yk1qUe-1W3Jcagtvt6MzE x2 (563, 520), compose d6SgYco423epLihCJaCAC x2 (545, 511), application zpv52oYmEUnCwJvu6lzEq x2 (564, 536), application xGpj52YhoRMiMvc0w8Zfn x2 (543, 521), application W9IJe3DQMlnTq3b3o8jK5 x2 (549, 505), application J__4Y8sloUNEmOY2wEUzv x1 waiting + 1 active (516/517; 492 active), application RiMFh9Dzhm1KscmidFU9b x2 (535, 497), application VI8eO0sn2MwrjPYDxOkuB x2 (533, 522), application YcJtQ-hidCUqrZvmlS3ky x1. (Names are IDs only; mapping to app names needs application-one, which is off limits for this task.) The clone step takes branch HEAD without a commit pin, so for these units only the earliest waiting job needs to run; the owners cleaning their own is the safe route.

### Two options for Amin
A. Raise to 3 (then 4), with the back-off rules.
- How: MCP settings-updateBuildsConcurrency, value 3; sample every 5 min for 30 min; step straight back to 2 on IO full avg60 > 25 on two samples in a row or > 40 once, D-state > 10, a BuildKit "frontend grpc server closed unexpectedly" (grep -c on /etc/dokploy/logs/ on devino-third, no log lines printed), or a hung build. After 30 clean minutes go to 4, watch 30 more, stop at 4. Takes effect at the next queue add/finish; rollback is the same tool, value 2, also live.
- Pros: the only lever that adds queue slots (the lane is capped by this one number); it is live and reversible in seconds; running jobs are never disturbed. Cuts the backlog wait, mostly for the 47 waiting jobs.
- Cons/risks: devino-third IO already swings to full 28-34 from CI alone, so 3 jobs of nixpacks/docker builds will push peaks past the 10-11 levels (51.7 at 6). The 10-14 T-1869 BuildKit grpc failures happened exactly under concurrent builds, and hit Postify PROD deploys. A stall hurts CI runners too. The D-state > 10 rule would trip often (27 seen at 05:17Z with no extra builds), so back-offs may be frequent; consider setting D-state > 20 as the hard rule.
B. Move a share of builds to the Main Build Server (z23s7X5TGtmf0VRFc3Q43, 192.168.2.217 = devino-second).
- Load there: 28 threads, load 21.8 / 28.3 / 32.2, 11 CI runners, IO PSI some avg60 18.7 / avg300 13, D-state 12, RAM available 99 GiB of 126, / 37% used (2.2T free). It is the k3s control plane. As busy as devino-third.
- Pros: spreads the IO to a second set of NVMes (two disks), so devino-third's NVMe gets relief; has free disk.
- Cons: adds no queue slot (lanes follow deploy target, devino-first = LOCAL), so it only helps if combined with A. It lacks the dokploy-registry-tunnel (ssh -L 5000 to devino-first), so builds could not push to localhost:5000 until one is set up. Per app/compose buildServerId and buildRegistryId must be changed by hand (about 98 apps and 51 composes are on devino-third); compose with a custom command cannot use a build server. server-all returned UNAUTHORIZED for this agent, so I could not read its Dokploy status or whether any app already uses it (Amin's 10-07 note says none). A control-plane box hosting builds and CI risks k3s impact.
- Neither A nor B is a free win; C (not asked, for completeness): cut RUNNER_SLOTS_MIN/MAX on devino-third's ci-slot-controller to free IO, then do A.

### Code check answers and rollback (v0.30.8-community.29)
(a) Live, no restart: yes, via resolveConcurrency on every drainPartition tick (job add or finish). (b) Disturbs no jobs: the mutation only updates webServerSettings.buildsConcurrency and writes an audit row; running jobs are untouched; the wait queue and journal are unchanged. Rollback: settings-updateBuildsConcurrency with value 2 (same tool).
