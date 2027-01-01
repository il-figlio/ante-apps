// Synthetic use cases: three coding workspaces (Product team, Open source, Platform) and a
// manufacturing RFQ quote packet.
// Every project, agent, person, file, number and domain here is invented.
import type { Step } from "../script";
import type { Case } from "./types";

type Line = Extract<Step, { edit: string }>["lines"][number];
const ctx = (number: number, text: string): Line => ({ kind: "context", number, text });
const add = (number: number, text: string): Line => ({ kind: "add", number, text });
const del = (number: number, text: string): Line => ({ kind: "del", number, text });

const enterprise: Case = {
  audience: "Enterprise IT",
  projects: ["Keystone", "Auditrail"],
  agents: [{ name: "Gatekeeper", projects: ["Keystone", "Auditrail"] }],
  sessions: [
    {
      title: "SSO migration", harness: "ante", project: "Keystone",
      history: [
        "How many apps still use the legacy login?",
        "**7 of 23** internal apps still use the legacy session cookie. Payroll and Expenses are the largest.",
      ],
    },
    { title: "Audit log", harness: "ante", project: "Keystone", history: [] },
    { title: "Role cleanup", harness: "ante", project: "Keystone", history: [] },
    { title: "Retention policy", harness: "ante", project: "Auditrail", history: [] },
  ],
  prompts: [
    { session: "Audit log", text: "Record every role change in the audit log with who, what and when." },
    { session: "SSO migration", text: "Check the identity provider docs for the SCIM group limits." },
  ],
  agentPrompt: "Move Keystone's remaining apps to SSO, clean up stale roles and set audit retention. Start the sessions and keep me posted.",
  scripts: [
    {
      match: "Move Keystone's remaining apps to SSO",
      steps: [
        { say: "I'll split this into the login cutover, a stale role audit and the Auditrail retention rule." },
        { launch: { project: "Keystone", harness: "ante", prompt: "Switch the Expenses app to the OIDC login flow." } },
        { launch: { project: "Keystone", harness: "ante", prompt: "List roles with no members for 90 days." } },
        { launch: { project: "Auditrail", harness: "ante", prompt: "Keep audit events for 400 days, then archive them." } },
        { say: "Three sessions are running. Nothing is removed until you approve it." },
      ],
    },
    {
      match: "Keep audit events for 400 days",
      steps: [
        { read: ["store/retention.sql"] },
        { edit: "store/retention.sql", lines: [
          ctx(6, "CREATE OR REPLACE VIEW events_expiring AS"),
          del(7, "  SELECT id FROM audit_events WHERE at < now() - interval '90 days';"),
          add(7, "  SELECT id FROM audit_events WHERE at < now() - interval '400 days'"),
          add(8, "    AND archived_at IS NULL;"),
        ] },
        { shell: "make archive-dry-run", output: "events older than 400 days: 0\nevents archived last run: 0\nnext archive: 2027-01-01" },
        { say: "Retention is now **400 days**, up from 90. No events are old enough to archive yet." },
      ],
    },
    {
      match: "Switch the Expenses app",
      steps: [
        { read: ["apps/expenses/auth.ts"] },
        { edit: "apps/expenses/auth.ts", lines: [
          del(11, "app.use(legacySession({ cookie: \"exp_sid\" }))"),
          add(11, "app.use(oidc({ issuer: \"https://id.keystone.example\","),
          add(12, "  clientId: env.EXPENSES_CLIENT_ID, scopes: [\"openid\", \"groups\"] }))"),
        ] },
        { shell: "npm test -- expenses/auth", output: " ✓ auth.test.ts (8 tests) 51ms" },
        { say: "Expenses now signs in through OIDC. **6 apps** remain on the legacy cookie." },
      ],
    },
    {
      match: "no members for 90 days",
      steps: [
        { shell: "go run ./cmd/roles stale --days 90", output: "ROLE                  APP        LAST MEMBER\nexpenses-approver-old Expenses   2026-06-02\nwiki-guest            Wiki       2026-03-17\nreports-beta          Reports    2026-08-30" },
        { say: "Found **3 stale roles**. I've listed them for review and changed nothing." },
      ],
    },
    {
      match: "Record every role change",
      steps: [
        { read: ["internal/roles/service.go", "internal/audit/log.go"] },
        { edit: "internal/roles/service.go", lines: [
          ctx(42, "\tif err := s.store.Assign(ctx, userID, role); err != nil {"),
          ctx(43, "\t\treturn err"),
          ctx(44, "\t}"),
          add(45, "\ts.audit.Write(ctx, audit.Event{Actor: actorFrom(ctx), Action: \"role.assign\","),
          add(46, "\t\tTarget: userID, Detail: role, At: s.clock.Now()})"),
        ] },
        { shell: "go test ./internal/roles/...", output: "ok  \tkeystone/internal/roles\t0.412s" },
        { say: "Assign and revoke now write an audit event with actor, target, role and timestamp. Tests pass." },
      ],
    },
    {
      match: "SCIM group limits",
      steps: [
        { shell: "app web.search --query \"Northgate ID SCIM group membership limits\"",
          output: "1. Northgate ID docs: SCIM provisioning\n2. Northgate ID docs: Rate limits\n3. Community: large group sync" },
        { shell: "app web.fetch --url https://docs.northgate-id.example/scim/limits",
          output: "Groups: up to 50,000 members. PATCH requests: 1,000 operations each. Rate: 100 requests per minute per tenant." },
        { say: "| Limit | Value |\n| --- | --- |\n| Members per group | 50,000 |\n| Operations per PATCH | 1,000 |\n| Requests per minute | 100 |\n\nOur largest group has 1,840 members, so a single PATCH batch fits." },
      ],
    },
  ],
  notes: [
    { title: "SSO cutover plan", kind: "note", project: "Keystone", priority: "high", body: "## Cutover\n\n1. Move one app per day\n2. Keep legacy login read-only for 14 days\n3. Remove legacy cookies after audit review" },
    { title: "Expenses OIDC", kind: "ticket", project: "Keystone", status: "in-progress", priority: "high" },
    { title: "Role change audit events", kind: "ticket", project: "Keystone", status: "in-progress", priority: "high" },
    { title: "Stale role review", kind: "ticket", project: "Keystone", status: "todo", priority: "medium" },
    { title: "Payroll SSO", kind: "ticket", project: "Keystone", status: "backlog", priority: "medium" },
    { title: "Wiki SSO", kind: "ticket", project: "Keystone", status: "done", priority: "low" },
    { title: "Event schema", kind: "note", project: "Auditrail", priority: "medium", body: "## Audit event\n\n| Field | Example |\n| --- | --- |\n| actor | u-1042 |\n| action | role.assign |\n| target | u-2210 |\n| at | UTC timestamp |" },
    { title: "400-day retention", kind: "ticket", project: "Auditrail", status: "in-progress", priority: "high" },
    { title: "Monthly access report", kind: "ticket", project: "Auditrail", status: "todo", priority: "medium" },
  ],
};

const infrastructure: Case = {
  audience: "Platform",
  projects: ["Bedrock", "Switchyard"],
  agents: [
    { name: "Steward", projects: ["Bedrock", "Switchyard"] },
    { name: "Change review", projects: ["Bedrock"] },
  ],
  sessions: [
    {
      title: "Terraform drift", harness: "ante", project: "Bedrock",
      history: [
        "What drifted in staging overnight?",
        "`terraform plan` shows **2 changes**: someone opened port 22 on `sg-app` and resized `cache-1` by hand.",
      ],
    },
    { title: "Node upgrades", harness: "ante", project: "Bedrock", history: [] },
    { title: "API rollout", harness: "ante", project: "Switchyard", history: [] },
  ],
  prompts: [
    { session: "Terraform drift", text: "Put the staging security group back to code and show me the plan before applying." },
    { session: "API rollout", text: "Roll out api v2.14 to staging with a canary and watch the error rate." },
  ],
  agentPrompt: "Get Bedrock ready for Friday's maintenance window. Start what you need and ask before anything touches a cluster.",
  scripts: [
    {
      match: "Get Bedrock ready for Friday's maintenance window",
      steps: [
        { say: "I'll prepare the node pool upgrade and check the pod budgets first." },
        { launch: { project: "Bedrock", harness: "ante", prompt: "Bump the staging node pool to the 1.34 image in Terraform." } },
        { launch: { project: "Bedrock", harness: "ante", prompt: "Check that every deployment has a PodDisruptionBudget." } },
        { say: "Two sessions are running. Applies stay behind your approval." },
      ],
    },
    {
      match: "Bump the staging node pool",
      steps: [
        { edit: "envs/staging/nodes.tf", lines: [
          ctx(12, "resource \"cloud_node_pool\" \"general\" {"),
          del(13, "  image_version = \"1.33.4\""),
          add(13, "  image_version = \"1.34.1\""),
          add(14, "  max_surge     = 1"),
          ctx(15, "}"),
        ] },
        { shell: "terraform plan -out=nodes.plan", output: "Plan: 0 to add, 1 to change, 0 to destroy." },
        { say: "The plan updates one node pool in place, one node at a time. Saved as `nodes.plan` for Friday." },
      ],
    },
    {
      match: "PodDisruptionBudget",
      steps: [
        { shell: "kubectl get deploy,pdb -n apps --context staging", output: "deployments: 9\npdbs: 7\nmissing: billing-worker, search-indexer" },
        { edit: "k8s/billing-worker/pdb.yaml", lines: [
          add(1, "apiVersion: policy/v1"),
          add(2, "kind: PodDisruptionBudget"),
          add(3, "metadata: { name: billing-worker }"),
          add(4, "spec: { minAvailable: 1, selector: { matchLabels: { app: billing-worker } } }"),
        ] },
        { say: "7 of 9 deployments had a budget. Added one for **billing-worker**; **search-indexer** runs a single replica, so it needs a second replica first." },
      ],
    },
    {
      match: "staging security group back to code",
      steps: [
        { read: ["envs/staging/network.tf"] },
        { shell: "terraform plan -target=cloud_security_group.app",
          output: "~ cloud_security_group.app\n  - ingress { port = 22, cidr = \"0.0.0.0/0\" }\n\nPlan: 0 to add, 1 to change, 0 to destroy." },
        { shell: "terraform apply -target=cloud_security_group.app", approve: true, output: "cloud_security_group.app: Modifications complete after 3s\n\nApply complete! Resources: 0 added, 1 changed, 0 destroyed." },
        { say: "Port 22 is closed again on `sg-app`. The `cache-1` resize is still open; it needs a decision on size." },
      ],
    },
    {
      match: "api v2.14",
      steps: [
        { edit: "k8s/api/rollout.yaml", lines: [
          ctx(9, "    canary:"),
          ctx(10, "      steps:"),
          add(11, "        - setWeight: 10"),
          add(12, "        - pause: { duration: 10m }"),
          add(13, "        - analysis: { templates: [{ templateName: error-rate-under-1pct }] }"),
        ] },
        { shell: "kubectl apply -f k8s/api/rollout.yaml --context staging", approve: true, output: "rollout.argoproj.io/api configured" },
        { shell: "kubectl argo rollouts status api --context staging", output: "Status: Healthy\nStep: 3/3\nError rate: 0.2%" },
        { say: "v2.14 is fully rolled out on staging. The canary held at **0.2%** errors, under the 1% gate." },
      ],
    },
  ],
  notes: [
    { title: "Maintenance window", kind: "note", project: "Bedrock", priority: "high", body: "## Friday window\n\n- Node pool 1.33 → 1.34\n- One node at a time\n- Rollback: reapply `nodes.prev.plan`" },
    { title: "Staging drift", kind: "ticket", project: "Bedrock", status: "in-progress", priority: "high" },
    { title: "cache-1 size", kind: "ticket", project: "Bedrock", status: "todo", priority: "medium" },
    { title: "Missing pod budgets", kind: "ticket", project: "Bedrock", status: "in-progress", priority: "medium" },
    { title: "Drift alerts nightly", kind: "ticket", project: "Bedrock", status: "backlog", priority: "low" },
    { title: "Release v2.14", kind: "note", project: "Switchyard", priority: "medium", body: "## api v2.14\n\n- Canary 10% for 10 minutes\n- Gate: error rate under 1%\n- Then production, same steps, after sign-off" },
    { title: "Canary error gate", kind: "ticket", project: "Switchyard", status: "done", priority: "high" },
    { title: "search-indexer replicas", kind: "ticket", project: "Bedrock", status: "todo", priority: "low" },
  ],
};


const openSource: Case = {
  audience: "Open source",
  projects: ["Quillmark", "Docsite"],
  agents: [{ name: "Maintainer", projects: ["Quillmark", "Docsite"] }],
  sessions: [
    {
      title: "Windows CI failure", harness: "ante", project: "Quillmark",
      history: [
        "Why did main go red last night?",
        "Only the **windows-latest** job failed: 3 snapshot tests expect forward slashes in output paths and get backslashes. Linux and macOS pass.",
      ],
    },
    { title: "Release 2.4 notes", harness: "ante", project: "Quillmark", history: [] },
    { title: "Issue triage", harness: "ante", project: "Quillmark", history: [] },
    { title: "Plugin guide", harness: "ante", project: "Docsite", history: [] },
  ],
  prompts: [
    { session: "Windows CI failure", text: "Fix the Windows path separators in the snapshot output and rerun the tests." },
    { session: "Release 2.4 notes", text: "Draft the 2.4.0 changelog from everything merged since v2.3.1." },
  ],
  agentPrompt: "Get Quillmark 2.4 ready to release. Triage new issues, fix CI and update the docs; I'll tag it myself.",
  scripts: [
    {
      match: "Get Quillmark 2.4 ready to release",
      steps: [
        { say: "I'll triage the issues, draft the notes and update the plugin guide in separate sessions." },
        { launch: { project: "Quillmark", harness: "ante", prompt: "Label the issues opened this week and find duplicates." } },
        { launch: { project: "Quillmark", harness: "ante", prompt: "Draft the 2.4.0 changelog from everything merged since v2.3.1." } },
        { launch: { project: "Docsite", harness: "ante", prompt: "Document the new --plugin-dir flag in the plugin guide." } },
        { say: "Three sessions are running. The tag and the publish step stay with you." },
      ],
    },
    {
      match: "Label the issues opened this week",
      steps: [
        { shell: "quill-triage --since 7d --dry-run", output: "new issues: 11\nbug: 4  feature: 5  question: 2\nlikely duplicates: #812 → #790, #815 → #761" },
        { say: "11 new issues: 4 bugs, 5 feature requests, 2 questions. **#812** and **#815** look like duplicates of older issues. I've proposed labels and changed nothing." },
      ],
    },
    {
      match: "Draft the 2.4.0 changelog",
      steps: [
        { shell: "git log v2.3.1..HEAD --merges --oneline", output: "a41c2e0 Merge #808: --plugin-dir flag\n9be1f73 Merge #804: faster table rendering\n51d07aa Merge #799: fix footnote numbering in nested lists\n0c3e9d2 Merge #795: drop Node 20 support" },
        { edit: "CHANGELOG.md", lines: [
          add(1, "## 2.4.0"),
          add(2, ""),
          add(3, "- Add `--plugin-dir` to load plugins from a folder (#808)"),
          add(4, "- Render large tables about 2× faster (#804)"),
          add(5, "- Fix footnote numbering inside nested lists (#799)"),
          add(6, "- **Breaking:** require Node 22 or newer (#795)"),
        ] },
        { say: "Drafted 2.4.0 with four entries. #795 drops Node 20, so I marked it **breaking**; that may argue for 3.0." },
      ],
    },
    {
      match: "--plugin-dir flag in the plugin guide",
      steps: [
        { read: ["src/cli.rs", "docs/plugins.md"] },
        { edit: "docs/plugins.md", lines: [
          ctx(14, "## Loading plugins"),
          add(15, ""),
          add(16, "Pass `--plugin-dir ./plugins` to load every plugin in a folder. Later flags win when two plugins share a name."),
        ] },
        { say: "The plugin guide now covers `--plugin-dir` and the name-collision rule from `src/cli.rs`." },
      ],
    },
    {
      match: "Windows path separators",
      steps: [
        { read: ["src/output.rs", "tests/snapshots/links.snap"] },
        { edit: "src/output.rs", lines: [
          ctx(37, "fn display_path(path: &Path) -> String {"),
          del(38, "    path.display().to_string()"),
          add(38, "    path.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join(\"/\")"),
          ctx(39, "}"),
        ] },
        { shell: "cargo test", output: "test result: ok. 214 passed; 0 failed; 0 ignored" },
        { say: "Output paths now always use `/`, so snapshots match on every platform. All **214 tests** pass locally; CI will confirm Windows." },
      ],
    },
  ],
  notes: [
    { title: "2.4 release checklist", kind: "note", project: "Quillmark", priority: "high", body: "## 2.4.0\n\n- [x] Freeze features\n- [ ] Green CI on all three platforms\n- [ ] Changelog reviewed\n- [ ] Tag and publish (maintainer only)" },
    { title: "Windows snapshot paths", kind: "ticket", project: "Quillmark", status: "in-progress", priority: "high" },
    { title: "Duplicate issues #812 #815", kind: "ticket", project: "Quillmark", status: "todo", priority: "low" },
    { title: "Node 22 minimum", kind: "ticket", project: "Quillmark", status: "done", priority: "medium" },
    { title: "Table rendering speed", kind: "ticket", project: "Quillmark", status: "done", priority: "medium" },
    { title: "Plugin guide", kind: "ticket", project: "Docsite", status: "in-progress", priority: "medium" },
    { title: "Versioned docs", kind: "ticket", project: "Docsite", status: "backlog", priority: "low" },
  ],
};

// A request-for-quotation review packet for a manufacturing estimator. Read-only and human-reviewed:
// the agent prepares evidence, the estimator prices and approves. Customer, parts and numbers are invented.
const rfq: Case = {
  audience: "Manufacturing RFQ",
  projects: ["Quotedesk", "Partsbook"],
  agents: [{ name: "Quote prep", projects: ["Quotedesk", "Partsbook"] }],
  sessions: [
    {
      title: "RFQ 2611 packet", harness: "ante", project: "Quotedesk",
      history: [
        "What came in with RFQ 2611?",
        "An email from a buyer at **Corbel Works**, two drawings, a bill of materials spreadsheet and a revision note. Nothing has been priced.",
      ],
    },
    { title: "Stale approvals", harness: "ante", project: "Quotedesk", history: [] },
    { title: "BOM units", harness: "ante", project: "Partsbook", history: [] },
  ],
  prompts: [
    { session: "RFQ 2611 packet", text: "Build the review packet for RFQ 2611. Cite a source for every field and flag every conflict." },
    { session: "Stale approvals", text: "If a revised drawing arrives after the estimator approves a packet, expire that approval." },
  ],
  agentPrompt: "Prepare this week's RFQs for the estimator. Start what you need. Pricing and customer replies stay with the estimator.",
  scripts: [
    {
      match: "Prepare this week's RFQs for the estimator",
      steps: [
        { say: "I'll build packets for the two new RFQs and fix the unit parsing that tripped last week." },
        { launch: { project: "Quotedesk", harness: "ante", prompt: "Build review packets for RFQs 2612 and 2613, read-only." } },
        { launch: { project: "Partsbook", harness: "ante", prompt: "Parse BOM quantities written as \"ea\" or \"pcs\"." } },
        { say: "Two sessions are running. Each packet goes to the estimator for review; nothing is priced or sent." },
      ],
    },
    {
      match: "Build the review packet for RFQ 2611",
      steps: [
        { read: ["rfq/2611/email.eml", "rfq/2611/B-104_rev-C.pdf", "rfq/2611/bom.xlsx", "rfq/2611/revision-note.txt"] },
        { shell: "quotedesk extract rfq/2611 --read-only --cite",
          output: "fields extracted: 18\nwith source: 18\nconflicts: 2\nmissing: 1" },
        { say: "## RFQ 2611 review packet\n\n| Item | Evidence | Estimator action |\n| --- | --- | --- |\n| Bracket B-104 | Email asks for **250**; BOM row 4 lists **200** | Confirm quantity before pricing |\n| Drawing revision | Revision note cites **rev D**; attached drawing is **rev C** | Request the current drawing |\n| Finish | No finish in email, drawing or BOM | Ask the buyer or record an approved assumption |\n\n15 other fields agree across sources. The packet is ready for your review; I haven't priced anything." },
      ],
    },
    {
      match: "Build review packets for RFQs 2612 and 2613",
      steps: [
        { shell: "quotedesk extract rfq/2612 rfq/2613 --read-only --cite",
          output: "2612: 14 fields, 14 with source, 0 conflicts\n2613: 22 fields, 22 with source, 2 conflicts (quantity, material grade)" },
        { say: "**2612** is clean. **2613** has two conflicts: the quantity differs between the email and the BOM, and the drawing calls for 6061 aluminum while the BOM says 6063. Both are flagged in its packet." },
      ],
    },
    {
      match: "Parse BOM quantities",
      steps: [
        { read: ["partsbook/bom.py"] },
        { edit: "partsbook/bom.py", lines: [
          ctx(52, "def parse_qty(cell: str) -> int:"),
          del(53, "    return int(cell.strip())"),
          add(53, "    value = re.sub(r\"\\s*(ea|pcs?)\\.?$\", \"\", cell.strip(), flags=re.I)"),
          add(54, "    return int(value.replace(\",\", \"\"))"),
        ] },
        { shell: "pytest tests/test_bom.py -q", output: "..........  10 passed in 0.3s" },
        { say: "Quantities like `250 ea`, `1,200 pcs` and `40 pc.` now parse. 10 tests pass." },
      ],
    },
    {
      match: "expire that approval",
      steps: [
        { read: ["quotedesk/approvals.py", "quotedesk/packet.py"] },
        { edit: "quotedesk/approvals.py", lines: [
          ctx(18, "def is_valid(approval: Approval, packet: Packet) -> bool:"),
          del(19, "    return approval.packet_id == packet.id"),
          add(19, "    # An approval covers the exact inputs the estimator saw."),
          add(20, "    return approval.packet_id == packet.id and approval.inputs_digest == packet.inputs_digest()"),
        ] },
        { shell: "pytest tests/test_approvals.py -q", output: "......  6 passed in 0.2s" },
        { say: "Each approval now records a digest of the packet's inputs. A new drawing revision changes the digest, so the old approval no longer counts and the packet returns to review." },
      ],
    },
  ],
  notes: [
    { title: "Packet rules", kind: "note", project: "Quotedesk", priority: "high", body: "## Review packet\n\n- Every field cites its source document\n- Conflicts are flagged, never resolved silently\n- Read-only: no pricing, no orders, no customer replies\n- The estimator approves each packet" },
    { title: "RFQ 2611", kind: "ticket", project: "Quotedesk", status: "in-progress", priority: "high" },
    { title: "RFQ 2613 conflicts", kind: "ticket", project: "Quotedesk", status: "todo", priority: "high" },
    { title: "Expire stale approvals", kind: "ticket", project: "Quotedesk", status: "in-progress", priority: "medium" },
    { title: "RFQ 2612", kind: "ticket", project: "Quotedesk", status: "done", priority: "medium" },
    { title: "BOM unit parsing", kind: "ticket", project: "Partsbook", status: "in-progress", priority: "medium" },
    { title: "Revision letter formats", kind: "note", project: "Partsbook", priority: "low", body: "## Revisions\n\nDrawings use letters A–Z, skipping I and O. A revision note can cite a newer letter than the attached drawing; flag it." },
  ],
};

export const CASES_A: Case[] = [enterprise, openSource, infrastructure, rfq];
