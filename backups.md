---
title: "Dokploy Backups and Restore"
description: "Back up Dokploy databases, volumes and the server itself to S3, SFTP or rclone, with policies, encryption, restore and the Backup Center in Community Edition."
permalink: /backups/
---

# Dokploy backups: databases, volumes, policies and restore

[Dokploy Community Edition](https://dokploy-community.devino.ca/) backs up databases, named volumes and the Dokploy server itself to a destination you choose, on a schedule or by hand. The fork adds a Backup Center with backup policies, coverage, file browsing, an activity feed, encryption at rest and more destination types. This page covers destinations, each kind of backup, restore, policies and the limits.

## Add a backup destination

Every backup writes to a destination. Open **Settings, S3 Destinations**, a card titled **Backup Destinations**, and add one.

- **Provider.** Pick an S3-compatible provider (AWS, Cloudflare R2, Wasabi, DigitalOcean Spaces, Minio and others, or **Any other S3 compatible provider**), **SFTP**, **FTP** or **Generic rclone remote**.
- **Fields.** For S3 they are Access Key Id, Secret Access Key, Bucket, Endpoint and Region. SFTP and FTP use Username, Password, Path / Directory, Host and Port. You can add rclone flags and choose a server to test from.
- **Test Connection** lists the remote with rclone and tells you whether it worked.
- **Encryption at rest.** Switch on **Enable Encryption** to encrypt backups with rclone crypt (NaCl SecretBox). Set a password, ideally a **Salt Password**, and choose **Filename Encryption**: Off, Standard or Obfuscate, plus **Encrypt Directory Names**. Contents are always encrypted, names only if you choose. Lost passwords cannot be recovered. Encryption applies to S3 and generic rclone destinations. SFTP and FTP ignore it.

## Database backups

PostgreSQL, MySQL, MariaDB, MongoDB and LibSQL services have a **Backups** tab. A Compose service has one too, for a PostgreSQL, MariaDB, MySQL or MongoDB database inside it.

1. Open the service and its **Backups** tab, then click **Create Backup**.
2. Choose the **Destination**, the **Database** (empty backs up every MongoDB database) and the schedule. The schedule is a cron expression with presets such as every hour or every day at midnight. There is no time zone setting for backups.
3. Set a **Prefix Destination** (folder), an optional **Custom File Name**, **Keep the latest** (how many backups to keep, empty or 0 keeps everything) and **Enabled**.
4. Save. Use **Run Manual Backup** on the row for an immediate one, and **Backup Files** to see what is stored.

Each dump is streamed straight to the destination, with no copy kept on the server, and files carry a timestamp: `.sql.gz` for PostgreSQL, MySQL and MariaDB and `.bson.gz` for MongoDB. A failed upload deletes the partial file. **Keep the latest** counts every backup in the folder, whatever its custom name. A scheduled run skips a database that is stopped. Scheduled runs queue per server, 4 at a time by default (`DOKPLOY_BACKUP_CONCURRENCY`).

## Volume backups

Applications and Compose services have a **Volume Backups** tab. Click **Add Volume Backup** and set a task name, schedule, destination, the volume, a prefix and **Keep Latest Backups**. Dokploy packs the volume as a zstd-compressed `.tar.zst` (level 3), or a gzip `.tar.gz` on a server that has no `zstd`. Set `DOKPLOY_VOLUME_BACKUP_COMPRESSION` on the Dokploy service to `gzip` or `none` to change that for the whole instance; `none` writes the uncompressed `.tar` of earlier versions. Older `.tar` backups stay restorable and count toward **Keep Latest Backups** together with the compressed ones. **Turn Off Container During Backup** stops the container for the duration to avoid corrupt files, which interrupts the service briefly. **Run Manual Volume Backup** starts one by hand.

## Back up Dokploy itself

Under **Settings, Web Server**, the **Backups** card creates a backup of the Dokploy server. It contains a dump of the `dokploy` database and a copy of the Dokploy base path, zipped as `webserver-backup-<timestamp>.zip`. The switch **Include encryption key** stores the encryption key in the archive so environment variables can be restored on a new server. Anyone who can read the archive can then decrypt them. The same backup is on the **Instance** tab of the Backup Center. Managing it is limited to owners and admins.

## Restore

- **A database.** On the service's Backups tab click **Restore Backup**, choose the destination, search for a file (the list shows up to 100), and enter the database name. The database must be running. PostgreSQL restores with `pg_restore --clean --if-exists` and MongoDB with `mongorestore --drop`, so existing data is replaced. In the Backup Center you confirm twice and type the database name.
- **A volume.** On the Volume Backups tab click **Restore Volume Backup**. Dokploy creates a missing volume and restores into it. If the volume exists and no container uses it, Dokploy deletes that volume and restores into a fresh one, so its current contents are lost. It refuses a volume that any container still mounts, stopped containers included, and lists those containers instead. Remove them first.
- **Dokploy itself.** A web server restore needs a zip made by Dokploy. It wipes the base path, drops the `dokploy` database and restores the dump. Only owners and admins can run it.

## Backup policies and the Backup Center

The **Backups** item in the sidebar opens the Backup Center with the tabs **Coverage**, **Policies**, **Instance** and **Activity**.

- **Policies.** A policy creates the backup schedules for you. Choose a scope (**Entire organization**, **Specific projects** or **Specific environments**), switch on **Database dumps**, **Volume backups** or both, optionally filter by service type, and set the destination, schedule, prefix and **Keep the latest**. Dokploy creates an ordinary backup for every matching service, stored under `<prefix>/<project>/<service>` (names are sanitized). Compose services get volume backups only. These rows show a **Policy** badge and cannot be edited by hand. **Run now** and **Sync now** are on the policy card. Deleting a policy keeps its backups as manual ones unless you choose to delete them too.
- **Coverage.** A table of your services showing which have a database dump or a volume backup, with a **Not covered** badge for the rest.
- **Verification and browsing.** **Browse backups in the bucket** lists the real files at the destination with name, size and date, and shows **N in bucket** or **Nothing in bucket**. It proves that the files exist. It does not test a restore or check file contents.
- **Activity.** A feed of recent runs with the service, destination, whether a policy or a person started it, status and artifact.

## Notifications

A notification channel can send **Database Backup**, **Dokploy Backup** and **Volume Backup** events, on success and on failure.

## Automate backups

The REST API has `/api/backup.manualBackupPostgres` and the matching calls for the other databases, `/api/backup.manualBackupWebServer`, `/api/volumeBackups.runManually` and the `backupPolicy` procedures. Create a key as described in the [API guide](https://dokploy-community.devino.ca/api/). Over the [MCP server](https://dokploy-community.devino.ca/mcp-server/) the `dokploy:backups` scope covers backups, backup policies, volume backups and destinations.

## Limits

- A policy takes database dumps of PostgreSQL, MySQL, MariaDB, MongoDB and LibSQL services only. Applications, Redis and Compose services have no dump, so a policy covers them with volume backups, and it adds volume backups for the databases too when you switch them on.
- SFTP and FTP destinations are not encrypted by Dokploy, and downloads from the Backup Files dialog work for unencrypted S3 destinations only.
- Backups run on your servers and destinations. Dokploy does not store them for you.

## Common questions

**How do I move a database backup to a new server?** Add the same destination there, then use Restore Backup on a running database of the same type.

**Does a policy replace manual backups?** No. Both can exist for a service. The Coverage tab shows what is covered.

See also the [documentation index](https://dokploy-community.devino.ca/docs/), the [FAQ](https://dokploy-community.devino.ca/faq/) and the [home page](https://dokploy-community.devino.ca/).
