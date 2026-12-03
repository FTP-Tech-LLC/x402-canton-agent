# @ftptech/canton-party-replication

Operator tools for moving a Canton external party to a new node: offline party replication, Canton 3.7 or later. The party's owner signs each step with `canton-agent-wallet rehost sign`. These tools never see a key.

```bash
npx -y --ignore-scripts @ftptech/canton-party-replication@1.1.0 --help
```

The roles, steps and safety rules are in [RUNBOOK.md](RUNBOOK.md).
