# Plan: decommission ForexEdge from AWS (December 2026)

Account 805496480789, region ap-south-1. The account is shared with AgriFlow, QuantAxis and code-review-agent:
every command below names a ForexEdge resource by exact name or id, never a prefix, tag sweep or wildcard
delete. Irreversible once step 5 runs.

Who runs what: Claude runs read-only commands, the backup, the state edits, the termination-protection apply,
the emptying of the two app buckets and the ECR repositories, the leftover cleanup after destroy, the GitHub
changes and the docs PR. **The owner runs `terraform destroy` and the state-bucket delete.**

Shell for every step (Git Bash, repo root unless stated):

```sh
export AWS_PROFILE=forexedge AWS_REGION=ap-south-1 PYTHONIOENCODING=utf-8
TF=~/bin/tf-1.16.7/terraform.exe
```

## What exists today (read-only inventory, 2026-12-05)

**In Terraform state (69 managed resources + 3 data sources):** VPC, IGW, subnet, route table + association,
default SG (adopted), SG `forexedge-web` + 6 ingress + 1 egress rules, instance `i-07bf201695a09a268`
(t3.medium, **stopped**, termination protection **on**), `aws_ec2_instance_state`, EIP `eipalloc-04d6666160be4e488`
(43.204.152.125) + association, IAM roles `forexedge-ec2`, `forexedge-dlm`, `forexedge-github-deploy` (3 inline
policies, 2 managed attachments, 1 instance profile), 10 ECR repos `forexedge/*` + 10 lifecycle policies, buckets
`forexedge-results-…` and `forexedge-backups-…` with their PAB/ownership/SSE/policy (+ versioning and lifecycle
on backups), DLM policy `policy-095417a6ddaca32bf`, SNS `forexedge-alerts` + email subscription, 5 alarms
`forexedge-*`, and the two account-wide settings `aws_ebs_encryption_by_default.this` and
`aws_s3_account_public_access_block.this`.

The GitHub OIDC provider is only `data.aws_iam_openid_connect_provider.github` in state (no resource): destroy
cannot touch it.

**Not in Terraform (leftovers to clean after destroy):**

| What | Ids | Note |
|---|---|---|
| DLM snapshots of `vol-0d58ea33be908f5f6` (tag `forexedge:dlm=daily`) | snap-03cf858bd021eca2c, snap-020dadc4ef20ca80c, snap-07452d7a3c7ceb65c, snap-04ce68467aa39298e, snap-0e3d41d5f4d0c09fa, snap-048348dba7d473881, snap-0d36b275360eb0db3 | 7 × 40 GiB. The 7 `quantaxis-demo` snapshots (vol-0c90509fa0f04e6b3) and the QuantAxis DLM policy are **not** touched. DLM may add one more at 20:30 UTC before destroy: the list is re-read just before deleting, same tag **and** same volume id. |
| CloudWatch log groups | none | The CloudWatch agent sends metrics only. Existing groups are `/agriflow/*`, `/ecs/code-review-agent`, `/quantaxis/app`: not ours. |
| ECR images | 9/9/9/9/9/9/9/9/5/5 image ids in the 10 repos | Emptied in step 4 (repos are not `force_delete`). |
| S3 object versions | backups: 93 versions + 45 delete markers (10 `predeploy/`, 83 `transfer/`); results: 3 objects, unversioned | Emptied in step 4 (buckets are not `force_destroy`). |
| State bucket `forexedge-tfstate-805496480789` | 32 versions + 20 delete markers | Owner deletes it in step 6. |
| CloudWatch `CWAgent` metrics, SSM command history | — | Can't be deleted; no charge; expire by themselves. |
| DNS A records `forexedge.tech`, `www` → 43.204.152.125 (registrar) | — | **Owner, at the registrar, right after destroy**: once the EIP is released AWS can hand that address to another customer, whose server would then receive forexedge.tech traffic. |

## Open question for the owner (decide before step 1)

**The newest dump is older than the host's last run.** The host ran 2026-12-02 07:07 → 2026-12-05 07:27 UTC
(stopped by you this morning). The newest pre-deploy dump is `predeploy/20261203T193001Z-d05dbfad….sql.gz`, so
anything written between 2026-12-03 19:30 and 2026-12-05 07:27 UTC (research chats, replay sessions, backtest
runs of the demo users) is in no dump. Only the EBS volume (and the 2026-12-04 20:51 snapshot, partly) has it.

- **A (recommended): accept the 2026-12-03 19:30 dump** as the final backup. It is demo-user data only; the
  history is on the laptop already. Keeps your rule of not starting the host.
- B: start the host once, take a fresh dump with deploy.sh's backup step (needs a script run through
  `run-on-host.sh`; ~10 minutes of instance time), stop it, then continue. I'd write the exact commands for you.

The rest of the plan assumes A.

## Step 1. Final backup (no host start)

Destination: `data/backups/aws-final-2026-12/` (`data/` is git-ignored; checked with `git check-ignore`). The
dumps hold user data (emails, password hashes): never printed, never committed.

```sh
D=data/backups/aws-final-2026-12; mkdir -p "$D/predeploy" "$D/results"
git check-ignore -q "$D" || { echo "not ignored"; exit 1; }
aws s3 cp s3://forexedge-backups-805496480789/predeploy/ "$D/predeploy/" --recursive     # all 6 (16 KB each)
aws s3 cp s3://forexedge-results-805496480789/ "$D/results/" --recursive                # 3 backtest results.json
for f in "$D"/predeploy/*.sql.gz; do gzip -t "$f" && echo "ok $f"; done
(cd "$D" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
```

Then for the newest dump (`20261203T193001Z-d05dbfad….sql.gz`), on the local TimescaleDB container
`forexedge_tsdb` (127.0.0.1:15432), into a new database `forexedge_aws_final_restore`:

1. Check the first line is deploy.sh's self-contained header and the dump ends with pg_dump's completion line.
2. Refuse to continue if `forexedge_aws_final_restore` already exists (never reused, never the dev DB
   `$DB_NAME`); `CREATE DATABASE forexedge_aws_final_restore`.
3. `gunzip -c <dump> | docker exec -i forexedge_tsdb psql -X -q -v ON_ERROR_STOP=1 -U <container user> -d forexedge_aws_final_restore`
   (error text with quoted values masked, as restore-test.sh does).
4. Counts: rows per table in the dump (lines of each `COPY public.<t> … FROM stdin;` block up to `\.`; COPY
   text escapes newlines, so one line = one row) vs `SELECT count(*)` per restored table. Fails on zero tables,
   any mismatch, or an empty `users`.
5. `DROP DATABASE forexedge_aws_final_restore` (the `.sql.gz` is the backup; the scratch copy would only be a
   second, unencrypted copy of the user data). No `down -v`, no prune, no other database touched.

Report: file paths, sizes, sha256, the table | dump rows | restored rows table.

## Step 2. Inventory

Done above (re-run just before step 5 to catch drift).

## Step 3. Keep the account-wide settings

```sh
cd infra/terraform
$TF state rm aws_ebs_encryption_by_default.this aws_s3_account_public_access_block.this
$TF state list | grep -E 'ebs_encryption|account_public_access|openid'   # expect only data.aws_iam_openid_connect_provider.github
```

Both settings stay ON in AWS, owned by nobody's Terraform (QuantAxis/AgriFlow benefit from them too). State
is versioned, so the pre-`state rm` version stays recoverable until the bucket is deleted.

## Step 4. Prepare for destroy

**Termination protection off** with a small apply, overriding tfvars on the command line (tfvars stays
untouched, `instance_state = "stopped"` there already matches):

```sh
$TF plan -var enable_termination_protection=false -out=decom-tp.tfplan    # expect: 0 to add, 1 to change (aws_instance.app disable_api_termination true -> false), 0 to destroy
$TF apply decom-tp.tfplan
aws ec2 describe-instance-attribute --instance-id i-07bf201695a09a268 --attribute disableApiTermination --query DisableApiTermination.Value   # false
```

I show you the plan before applying; any other change in it and I stop.

**As run:** the plan also wanted to create `aws_ebs_encryption_by_default.this` and
`aws_s3_account_public_access_block.this` again (still declared in the `.tf` files after step 3), and
`-target=aws_instance.app` pulled the first one in through the instance's `depends_on`. So the apply was dropped
and the one attribute was set directly, which `plan -destroy` then refreshed:
`aws ec2 modify-instance-attribute --instance-id i-07bf201695a09a268 --no-disable-api-termination` (now `false`).

**Buckets and repositories: emptied with the CLI, not `force_destroy`/`force_delete`.** Why: flipping those
flags means editing committed `.tf` files that `check.sh` and the tests pin (`force_destroy = false` is a
deliberate guard), plus an apply that changes 12 resources, and destroy would still have to delete every
version anyway. The CLI empties exactly the named buckets/repos, the counts are visible before and after, and
the code stays rebuildable as is. This runs only after step 1's backup is verified.

```sh
# results (unversioned, 3 objects)
aws s3 rm s3://forexedge-results-805496480789 --recursive
# backups (versioned): every version and delete marker, in pages of <= 1000
B=forexedge-backups-805496480789
while :; do
  aws s3api list-object-versions --bucket "$B" --max-items 1000 --output json \
    --query '{Objects: [Versions, DeleteMarkers][][].{Key: Key, VersionId: VersionId}, Quiet: `true`}' > /tmp/v.json
  grep -q '"Key"' /tmp/v.json || break
  aws s3api delete-objects --bucket "$B" --delete file:///tmp/v.json
done
aws s3api list-object-versions --bucket "$B" --query '[length(Versions||`[]`), length(DeleteMarkers||`[]`)]'   # [0, 0]
# ECR: the 10 repositories by exact name
for r in auth-service market-service domain-service order-service ws-gateway replay-service ml-service \
         research-agent frontend ops; do
  ids=$(aws ecr list-images --repository-name "forexedge/$r" --query imageIds --output json)
  [ "$ids" = "[]" ] || aws ecr batch-delete-image --repository-name "forexedge/$r" --image-ids "$ids" >/dev/null
  echo "forexedge/$r $(aws ecr list-images --repository-name "forexedge/$r" --query 'length(imageIds)')"   # 0
done
```

(The temp file goes to the scratchpad in practice, not `/tmp`.)

## Step 5. Destroy plan, then STOP

```sh
$TF plan -destroy -out=decom-destroy.tfplan
$TF show -no-color decom-destroy.tfplan | grep -E '^  # .* will be destroyed' | sort
```

Expected: **67 to destroy** (69 − the 2 removed in step 3; the plan first said 66 from a miscount), 0 to add/change. I check every address against the
inventory: only `forexedge-*` names / the ids above, no `aws_ebs_encryption_by_default`, no
`aws_s3_account_public_access_block`, no OIDC provider. Then I give you the command:

```sh
cd infra/terraform && ~/bin/tf-1.16.7/terraform.exe apply decom-destroy.tfplan
```

(Applying the saved destroy plan destroys exactly what was reviewed; a changed world makes it fail as stale
instead of doing something else.)

## Step 6. After you confirm destroy succeeded

1. Re-list and delete the DLM snapshots, each by exact id, only if tagged `forexedge:dlm=daily` **and** from
   `vol-0d58ea33be908f5f6`:
   ```sh
   aws ec2 describe-snapshots --owner-ids self --filters Name=tag:forexedge:dlm,Values=daily Name=volume-id,Values=vol-0d58ea33be908f5f6 --query 'Snapshots[].SnapshotId' --output text
   aws ec2 delete-snapshot --snapshot-id snap-…     # one call per id from the list above
   ```
2. Log groups: none exist; re-checked, nothing deleted.
3. Check the root volume is gone (`delete_on_termination = true`).
4. Commands for **you** (state bucket, after everything else is confirmed gone):
   ```sh
   S=forexedge-tfstate-805496480789
   while :; do
     aws s3api list-object-versions --bucket "$S" --max-items 1000 --output json \
       --query '{Objects: [Versions, DeleteMarkers][][].{Key: Key, VersionId: VersionId}, Quiet: `true`}' > s.json
     grep -q '"Key"' s.json || break
     aws s3api delete-objects --bucket "$S" --delete file://s.json
   done; rm -f s.json
   aws s3api delete-bucket --bucket "$S"
   ```
5. **You, at the registrar:** remove the A records for `forexedge.tech` and `www`.

## Step 7. GitHub

```sh
gh workflow disable deploy.yml
gh workflow disable build-images.yml
gh variable delete AWS_DEPLOY_ROLE_ARN; gh variable delete AWS_REGION
gh variable delete AWS_INSTANCE_ID;     gh variable delete AWS_BACKUPS_BUCKET
gh workflow list; gh variable list
```

`ci.yml` stays (offline `infra:check`, no AWS variables). Done before the docs PR is merged.

## Step 8. Docs PR to main (docs only)

Branch `docs-aws-decommission` from `origin/main` (not from `fix-chat-tabs`). Files:

- `README.md`: the "Live:" line becomes "The live demo is not hosted right now (AWS decommissioned in December
  2026); see the demo video above" with the existing YouTube link.
- `docs/DEPLOY.md`: new section "11. Decommissioned 2026-12": date, what was deleted (the list from step 5 +
  leftovers), what was kept (account-wide EBS encryption and S3 public access block, the shared OIDC provider,
  CloudWatch metrics that expire), where the final backup is (`data/backups/aws-final-2026-12/` on the laptop,
  with its sha256 file; not in git), and how to rebuild: state bucket (7.1) + `terraform init -reconfigure`,
  termination protection back on, `terraform apply`, repository variables (8.1), re-enable the two workflows,
  first deploy (section 8 incl. bootstrap), DNS, then restore the dump (10.4). Also a note at the top of 7.7
  that it was carried out.
- `docs/plans/aws-decommission.md` (this file, with the actual results).
- `CLAUDE.md` "Current status": one line that the AWS deployment was decommissioned (proposed; say no if you
  want README/DEPLOY.md only).

`deploy.yml` ignores `docs/**` and `**/*.md`, and is disabled anyway. No Claude attribution.

## Step 9. Final read-only scan

One table, each row a query by exact name/id/tag, expected empty: EC2 instance `i-07bf…` (terminated or gone),
volumes `forexedge-root` / `vol-0d58…`, snapshots with `forexedge:dlm`, EIP `eipalloc-04d6…`, ECR `forexedge/*`,
S3 `forexedge-*` buckets, IAM roles and instance profile `forexedge-*`, SNS `forexedge-alerts`, alarms
`forexedge-*`, log groups, DLM `policy-095417a6ddaca32bf`, VPC tagged `Project=forexedge`, and
`resourcegroupstaggingapi get-resources --tag-filters Key=Project,Values=forexedge` (tag index lags; noted if
it still lists deleted ARNs). Plus a positive check that EBS default encryption and the account PAB are still
ON and the OIDC provider and the other projects' resources are still there.

## Results (2026-12-05)

- **Step 1:** 6 dumps + 3 `results.json` in `data/backups/aws-final-2026-12/` with `SHA256SUMS`, sizes equal to S3,
  gzip OK. The final dump `20261203T193001Z-d05dbfad….sql.gz` (16,581 bytes) restored into the empty scratch
  DB: 13 tables, every count equal (account_summary 1, backtest_runs 3, economic_events 193, instruments 29,
  migrations 26, orders 0, positions 0, replay_positions 7, replay_session_drawings 0, replay_session_indicators 0,
  replay_sessions 4, swap_rates 0, users 1); scratch DB dropped. **Found:** the dump covers `public` only; the
  `research_chat` schema was never backed up and is lost (BACKLOG 27).
- **Step 3:** both account-wide resources out of state; still ON in AWS.
- **Step 4:** termination protection off with the CLI (see "As run" above); results bucket 3 objects deleted,
  backups 93 versions + 45 delete markers deleted, ECR 82 images deleted, 0 failures.
- **Step 5:** `plan -destroy` 67 to destroy, 0 to add/change; every id checked against AWS (VPC
  `vpc-0e1d62a7dc8994e9b`, `Project=forexedge`, or `forexedge*` names). The owner applied the saved plan: 67 destroyed.
- **Step 6:** 7 DLM snapshots deleted by id (the 7 QuantAxis snapshots untouched); no ForexEdge log groups
  existed; root volume gone. State bucket: commands given to the owner.
- **Step 7:** `deploy` and `build-images` disabled_manually, `ci` active; the four variables deleted (none left).
- **Step 8:** docs PR from `origin/main` (README, DEPLOY.md section 11, BACKLOG 27, CLAUDE.md, this file).
- **Step 9:** nothing ForexEdge left in EC2, EBS, snapshots, EIP, ECR, IAM, SNS, alarms, log groups, DLM, VPC/SGs.
  The tagging index still listed 10 deleted ARNs (instance, volume, SGs/rules); each answered NotFound/terminated.
  EBS default encryption and the account PAB still ON, OIDC provider present, other projects' resources intact.
