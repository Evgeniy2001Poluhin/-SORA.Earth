# MSI encrypted-backup status snapshot

The existing `SoraBackupStatusFile` task runs quietly through its existing
`wscript.exe` action. Its VBS wrapper invokes `scripts/write_msi_backup_status.py`
inside the existing WSL distribution. The task schedule, principal and settings
are unchanged; the task does not pull, decrypt or restore a backup.

The previous wrapper appended `status_rc` and a date after JSON, making
`status-latest.json` invalid as a single JSON document. The writer now replaces
that file atomically with a versioned object containing `checked_at_utc`,
`status`, `transport_exit_code`, `error_code` and `backup`.

`backup` carries only the existing transport's seven status fields. A pass
requires a zero transport exit code, valid fields and a fresh encrypted backup.
Malformed output, command failure, stale backup or timeout produces a failed
snapshot and a nonzero task result. A failed atomic write returns2 and preserves
the previous snapshot. Neither stderr nor unvalidated raw output is copied into
the report. The temporary file is created beside the target and removed after
replacement or failure. An output symlink is refused.

A snapshot is historical evidence. Always read its `checked_at_utc`; a cached
pass is not a continuous availability/freshness monitor. The transport verifies
only the latest completed encrypted backup, not every retained directory.
`decryption: not_checked` remains explicit. A successful scheduled-task exit,
valid JSON or matching encrypted checksums does not prove a restore succeeded.

Operator example inside WSL (existing private paths, no credentials supplied):

```sh
python3 /mnt/c/Users/poluh/.sora-backups/control/write_msi_backup_status.py \
  --transport /mnt/c/Users/poluh/.sora-backups/control/backup_transport.py \
  --root /mnt/c/Users/poluh/.sora-backups/archives \
  --output /mnt/c/Users/poluh/.sora-backups/status-latest.json
```

The Windows task uses the same fixed arguments and keeps window style0.
Installation and rollback are operator actions: back up the previous wrapper
and status file, verify the writer SHA256, and confirm the task XML and transport
hash remain unchanged. No general MSI installer or new scheduled task is added
by this change. Local machine paths are examples for the existing installation.

Synthetic tests: `pytest tests/test_msi_backup_status.py -q`.
Actual installation evidence and task outcome are recorded separately by the
operator; this document alone is not proof of installation or recovery.


## Optional Mac pilot pull mode

The same writer can wrap the existing Mac receiver with `--pull-host`,
`--identity`, `--known-hosts` and an explicit `--database`. These are opt-in;
the installed Windows status-only task and its default arguments are unchanged.
The pull uses the existing transport and pinned SSH configuration, then checks
the newest local encrypted snapshot with the same explicit database identity.
Version2 adds `database` and `pull_exit_code`. A failed pull remains a failure
even if a cached archive is still fresh. Malformed transfer output or a snapshot
identity mismatch also fails. Native stderr is never copied into the report.

Transfer timeout is20minutes; on POSIX the writer kills the transfer process
group and reaps it before recording a failure. The following local verification
has its existing120second timeout. Atomic output failures return2 and preserve
the previous snapshot. The Mac receiver schedule remains every30minutes, with
RunAtLoad; Windows power settings remain unchanged.

Backup retrieval status is recorded atomically after each attempt. The checked_at_utc field shows the check time, not the copy creation time. If a new retrieval ends with an error, the overall status remains fail, even when the old local archive is fresh. The backup field describes only the last verified encrypted copy. decryption=not_checked means this run did not decrypt or restore the database. An old status file does not prove current healthy state: check its time and the last LaunchAgent error. Mac must be on, the user must be logged in, and the network must be available. This mechanism does not guarantee notification delivery or full server restoration.
